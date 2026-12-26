import UIKit
import UserNotifications

/// Sends what you answer from a notification, without the app open.
@MainActor
final class Answers: NSObject {
    let queue: AnswerQueue
    /// Tells iOS that everything it sent for us has been dealt with.
    var whenDelivered: (() -> Void)?

    /// Bodo often answers within a second, so a hiccup isn't worth a word.
    private static let tellAfter: Duration = .seconds(4)
    /// iOS stops the app about half a minute after a tap on a notification, and one try can take 12 seconds.
    private static let lastTry: Duration = .seconds(10)
    private static let folder = URL.applicationSupportDirectory.appending(path: "answers")

    /// Sends when there is a connection, also while the app isn't running.
    private lazy var later: URLSession = {
        let config = URLSessionConfiguration.background(withIdentifier: "\(Bundle.main.bundleIdentifier!).answers")
        config.timeoutIntervalForResource = AnswerQueue.keep
        return URLSession(configuration: config, delegate: self, delegateQueue: .main)
    }()
    private var received: [Int: Data] = [:]
    private var settling: [Task<Void, Never>] = []

    override init() {
        queue = AnswerQueue(
            file: Self.folder.appending(path: "waiting.json"),
            send: { answer in
                guard let board = Store.board else { return .unreachable }
                return await Bodo(url: board).send(answer)
            },
            wasSent: { answer in
                guard let board = Store.board else { return nil }
                return await Bodo(url: board).wasSent(answer)
            }
        )
        super.init()
        // Picks up what was sent while the app wasn't running
        _ = later
    }

    /// Takes an answer from a notification, and stays awake until Bodo has it or it has to wait.
    func give(_ answer: Answer) async {
        await queue.add(answer)
        await Alerts.mark(answer.tag, answered: true)
        let task = UIApplication.shared.beginBackgroundTask()
        defer { UIApplication.shared.endBackgroundTask(task) }

        let notice = Task {
            try await Task.sleep(for: Self.tellAfter)
            await sayWaits(answer)
        }
        let start = ContinuousClock.now
        for pause in [0, 1, 2, 3, 4] where ContinuousClock.now - start < Self.lastTry {
            try? await Task.sleep(for: .seconds(pause))
            // It is done, or the page has taken it over
            guard await waits(answer) else { return notice.cancel() }
            if await finish(answer, await queue.deliver(answer.key)) { return notice.cancel() }
        }
        _ = await notice.result
        await sendLater(answer)
    }

    private func waits(_ answer: Answer) async -> Bool {
        await queue.waiting.contains { $0.key == answer.key }
    }

    /// Tries all that wait.
    func flush() async {
        for (answer, heard) in await queue.flush() { await finish(answer, heard) }
    }

    /// The page has these now, and sends them itself.
    func handedOver(_ keys: Set<String>) async {
        await queue.remove(keys)
        for key in keys { await clear(key) }
    }

    /// What iOS still has goes to the old address.
    func boardChanged() {
        Task {
            for task in await later.allTasks { task.cancel() }
            await flush()
        }
    }

    // MARK: What became of it

    /// Whether it is over, one way or the other.
    @discardableResult
    private func finish(_ answer: Answer, _ heard: Heard) async -> Bool {
        switch heard {
        case .unreachable:
            return false
        case .sent:
            await clear(answer.key)
        case .refused(let why):
            await clear(answer.key)
            await Alerts.mark(answer.tag, answered: false)
            await say("Not sent", "You answered “\(answer.text)”. \(why)", answer)
        }
        return true
    }

    private func clear(_ key: String) async {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [key])
        try? FileManager.default.removeItem(at: Self.body(key))
        for task in await later.allTasks where task.taskDescription == key { task.cancel() }
    }

    private func sayWaits(_ answer: Answer) async {
        guard await waits(answer) else { return }
        await say("Not sent yet", "“\(answer.text)” goes out by itself once Bodo can be reached. Open Bodo to send it sooner.", answer)
    }

    private func say(_ title: String, _ body: String, _ answer: Answer) async {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.userInfo = ["item": answer.id]
        // The same name, so one takes the place of the other
        try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: answer.key, content: content, trigger: nil))
    }

    // MARK: With the app closed

    private static func body(_ key: String) -> URL { folder.appending(path: "\(key).json") }

    /// Leaves it to iOS. `after` a try that failed it waits a little longer each time.
    private func sendLater(_ answer: Answer, after wait: TimeInterval = 0) async {
        guard let board = Store.board, let request = try? Bodo(url: board).posting(answer) else { return }
        guard await !later.allTasks.contains(where: { $0.taskDescription == answer.key && $0.state == .running }) else { return }
        let file = Self.body(answer.key)
        do {
            try request.httpBody?.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch { return }
        var plain = request
        plain.httpBody = nil
        let task = later.uploadTask(with: plain, fromFile: file)
        task.taskDescription = answer.key
        if wait > 0 { task.earliestBeginDate = Date(timeIntervalSinceNow: wait) }
        task.resume()
    }

    private func sentLater(_ key: String, _ heard: Heard) async {
        guard let answer = await queue.waiting.first(where: { $0.key == key }) else { return }
        if heard != .unreachable {
            await queue.remove([key])
            await finish(answer, heard)
        } else {
            let age = Date.now.timeIntervalSince1970 - answer.at / 1000
            // Too old to go out: this only asks whether it had arrived
            if age > AnswerQueue.keep, await finish(answer, await queue.deliver(key)) { return }
            await sendLater(answer, after: min(max(age / 2, 30), 900))
        }
    }
}

extension Answers: URLSessionDataDelegate {
    nonisolated func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        let id = dataTask.taskIdentifier
        MainActor.assumeIsolated { received[id, default: Data()].append(data) }
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: (any Error)?) {
        let id = task.taskIdentifier
        let response = task.response
        let key = task.taskDescription
        let failed = error != nil
        let cancelled = (error as? URLError)?.code == .cancelled
        MainActor.assumeIsolated {
            let data = received.removeValue(forKey: id) ?? Data()
            guard let key, !cancelled else { return }
            let heard = response.flatMap { failed ? nil : Bodo.heard($0, data) } ?? .unreachable
            settling.append(Task { await sentLater(key, heard) })
        }
    }

    nonisolated func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        MainActor.assumeIsolated {
            let settled = settling
            settling = []
            Task {
                for one in settled { await one.value }
                whenDelivered?()
                whenDelivered = nil
            }
        }
    }
}
