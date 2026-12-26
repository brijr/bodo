import UIKit
import UserNotifications

/// Notifications for this phone: whether they are on, and the number on the icon.
@MainActor
final class Alerts {
    struct Failure: LocalizedError {
        var errorDescription: String?
    }

    private var bodo: Bodo? { Store.board.map { Bodo(url: $0) } }
    private var registering: [CheckedContinuation<String, any Error>] = []

    /// Nil until it has been asked for once.
    private var wanted: Bool? {
        get { Store.defaults.object(forKey: "alerts") as? Bool }
        set { Store.defaults.set(newValue, forKey: "alerts") }
    }
    private var showQuestion: Bool {
        get { Store.defaults.object(forKey: "showQuestion") as? Bool ?? true }
        set { Store.defaults.set(newValue, forKey: "showQuestion") }
    }
    /// What Apple calls this phone, and Bodo too.
    private var endpoint: String? {
        get { Store.defaults.string(forKey: "endpoint") }
        set { Store.defaults.set(newValue, forKey: "endpoint") }
    }

    // MARK: On and off

    /// Whether they are on. Turns them on the first time, and says so to Bodo again every other time.
    func check(showQuestion: Bool) async -> Bool {
        guard wanted != false else { return false }
        do {
            try await turnOn(showQuestion: showQuestion)
            return true
        } catch {
            // Without a connection nothing has changed
            return wanted == true
        }
    }

    func turnOn(showQuestion: Bool) async throws {
        guard let bodo else { return }
        self.showQuestion = showQuestion
        guard try await bodo.reachesApp() else {
            throw Failure(errorDescription: "This Bodo has no key from Apple yet. Its README says how to give it one.")
        }
        let center = UNUserNotificationCenter.current()
        let before = await center.notificationSettings().authorizationStatus
        guard try await center.requestAuthorization(options: [.alert, .sound, .badge]) else {
            wanted = false
            // iOS only asks once
            if before == .denied, let settings = URL(string: UIApplication.openNotificationSettingsURLString) {
                await UIApplication.shared.open(settings)
            }
            throw Failure(errorDescription: "Notifications are off for Bodo in this iPhone’s Settings.")
        }
        let endpoint = "apple:\(try await register())"
        let keys = try PushKeys.savedOrNew()
        try await bodo.subscribe(
            Bodo.Phone(
                endpoint: endpoint,
                topic: Bundle.main.bundleIdentifier,
                keys: .init(p256dh: keys.publicKey.base64URL, auth: keys.auth.base64URL),
                showQuestion: showQuestion
            ))
        self.endpoint = endpoint
        wanted = true
    }

    func turnOff() async throws {
        wanted = false
        guard let bodo, let endpoint else { return }
        try await bodo.unsubscribe(Bodo.Phone(endpoint: endpoint))
    }

    func test() async throws {
        guard let bodo, let endpoint else { throw Failure(errorDescription: "Turn alerts off and on again.") }
        try await bodo.test(Bodo.Phone(endpoint: endpoint))
    }

    /// The phone moves to another Bodo, so this one stops sending to it.
    func forget(_ board: URL) {
        if wanted == true { wanted = nil }
        guard let endpoint else { return }
        Task { try? await Bodo(url: board).unsubscribe(Bodo.Phone(endpoint: endpoint)) }
    }

    private func register() async throws -> String {
        let patience = Task {
            try await Task.sleep(for: .seconds(15))
            registered(.failure(Failure(errorDescription: "Apple didn’t answer. Try again in a moment.")))
        }
        defer { patience.cancel() }
        return try await withCheckedThrowingContinuation {
            registering.append($0)
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    func registered(_ result: Result<String, any Error>) {
        for waiting in registering { waiting.resume(with: result) }
        registering = []
    }

    // MARK: What waits

    /// Something came through Apple, with what waits now.
    func heard(_ info: [AnyHashable: Any]) async {
        let keys = PushKeys.saved()
        guard let message = Message(userInfo: info, keys: keys), let count = message.count else { return }
        await update(count: count, open: message.open)
    }

    /// Asks Bodo what waits, which may have changed without word of it.
    func refresh() async {
        guard wanted == true, let now = try? await bodo?.waiting() else { return }
        await update(count: now.count, open: now.open)
    }

    /// The board on the screen knows best.
    func use(count: Int) async {
        await update(count: count, open: nil)
    }

    private func update(count: Int, open: [String]?) async {
        var waiting = Waiting.saved
        waiting.heard(count: count, open: open)
        await show(waiting)
        await Waiting.tidy(open: open, keys: PushKeys.saved())
    }

    /// Counts a question as answered from the tap on, or again when Bodo turned the answer down.
    static func mark(_ tag: String?, answered: Bool) async {
        guard let tag else { return }
        var waiting = Waiting.saved
        if answered { waiting.answered.insert(tag) } else { waiting.answered.remove(tag) }
        Waiting.saved = waiting
        try? await UNUserNotificationCenter.current().setBadgeCount(waiting.number)
    }

    private func show(_ waiting: Waiting) async {
        Waiting.saved = waiting
        try? await UNUserNotificationCenter.current().setBadgeCount(waiting.number)
    }
}

extension Data {
    var base64URL: String {
        base64EncodedString().replacing("+", with: "-").replacing("/", with: "_").replacing("=", with: "")
    }
}
