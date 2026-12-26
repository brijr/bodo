import Foundation

/// An answer on its way, from the tap until Bodo has it. The board keeps the same thing, `Outgoing` in
/// src/web/drafts.ts, so it can take over what waits here.
struct Answer: Codable, Equatable, Identifiable, Sendable {
    /// What Bodo knows it by, so it counts once however often it is sent.
    var key: String
    /// The card it answers.
    var id: String
    var text: String
    /// Which question it is for.
    var about: String
    var to: Target
    /// When it was tapped, in milliseconds.
    var at: Double
    var waiting = true

    /// Its tag, for the number on the icon.
    var tag: String?

    init(text: String, message: Message, to: Target, now: Date = .now) {
        key = Self.newKey(now)
        id = message.item ?? ""
        self.text = text
        about = message.body?.components(separatedBy: "\n").first ?? ""
        self.to = to
        at = (now.timeIntervalSince1970 * 1000).rounded(.down)
        tag = message.tag
    }

    /// The same shape as `newSendKey` in src/web/api.ts: when it was, and 8 random bytes.
    static func newKey(_ now: Date) -> String {
        let time = String(Int(now.timeIntervalSince1970 * 1000), radix: 36)
        let random = (0..<8).map { _ in String(format: "%02x", UInt8.random(in: .min ... .max)) }.joined()
        return String(repeating: "0", count: max(0, 9 - time.count)) + time + random
    }
}

/// What became of one try.
enum Heard: Equatable, Sendable {
    case sent
    /// Bodo never answered, so it may or may not have arrived.
    case unreachable
    /// Bodo turned it down, with its reason.
    case refused(String)
}

/// Keeps answers on this phone until Bodo has them, by the rules of src/web/queue.ts: each goes out under
/// the key it got at the tap, oldest first, by itself for 12 hours and no longer.
actor AnswerQueue {
    static let keep: TimeInterval = 12 * 3600

    private let file: URL
    private let send: @Sendable (Answer) async -> Heard
    /// Whether Bodo has one, or nil when it can't be asked.
    private let wasSent: @Sendable (Answer) async -> Bool?
    private let now: @Sendable () -> Date
    private var answers: [Answer]
    private var going: Set<String> = []

    init(
        file: URL,
        send: @escaping @Sendable (Answer) async -> Heard,
        wasSent: @escaping @Sendable (Answer) async -> Bool?,
        now: @escaping @Sendable () -> Date = { .now }
    ) {
        self.file = file
        self.send = send
        self.wasSent = wasSent
        self.now = now
        answers = (try? JSONDecoder().decode([Answer].self, from: Data(contentsOf: file))) ?? []
    }

    var waiting: [Answer] { answers }

    /// Keeps one. Call before it is first sent.
    func add(_ answer: Answer) {
        answers.append(answer)
        save()
    }

    /// Tries one, and lets go of it unless Bodo can't be reached.
    func deliver(_ key: String) async -> Heard {
        guard let answer = answers.first(where: { $0.key == key }), !going.contains(key) else { return .unreachable }
        going.insert(key)
        defer { going.remove(key) }
        let heard = abs(now().timeIntervalSince1970 - answer.at / 1000) > Self.keep ? await lookUp(answer) : await send(answer)
        if heard != .unreachable { remove([key]) }
        return heard
    }

    /// Tries all that wait, until one can't be sent.
    func flush() async -> [(Answer, Heard)] {
        var done: [(Answer, Heard)] = []
        for answer in answers.sorted(by: { $0.at < $1.at }) where !going.contains(answer.key) {
            let heard = await deliver(answer.key)
            // The rest would wait as well
            if heard == .unreachable { break }
            done.append((answer, heard))
        }
        return done
    }

    func remove(_ keys: Set<String>) {
        answers.removeAll { keys.contains($0.key) }
        save()
    }

    /// Too old to go out by itself, but it may have arrived without word of that getting back.
    private func lookUp(_ answer: Answer) async -> Heard {
        switch await wasSent(answer) {
        case true?: .sent
        case false?: .refused("That was over 12 hours ago, so it didn’t go out by itself.")
        case nil: .unreachable
        }
    }

    private func save() {
        let folder = file.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        // Written to while the phone is locked
        try? JSONEncoder().encode(answers).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}
