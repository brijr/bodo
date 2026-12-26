import Foundation
import UserNotifications

/// What the app and its notification helper both read and write.
enum Store {
    static let group = Bundle.main.object(forInfoDictionaryKey: "BodoGroup") as? String ?? ""
    static var defaults: UserDefaults { UserDefaults(suiteName: group) ?? .standard }

    static var board: URL? {
        get { defaults.url(forKey: "board") }
        set { defaults.set(newValue, forKey: "board") }
    }
}

/// What waits, as far as this phone knows, for the number on the icon.
struct Waiting: Codable, Equatable, Sendable {
    var count = 0
    var open: [String]?
    /// Answered on this phone, though Bodo may not have it yet.
    var answered: Set<String> = []

    var number: Int {
        guard let open else { return max(0, count - answered.count) }
        return max(0, count - answered.intersection(open).count)
    }

    /// Takes in what Bodo says now.
    mutating func heard(count: Int, open: [String]?) {
        self.count = count
        self.open = open
        if let open { answered.formIntersection(open) }
    }

    static var saved: Waiting {
        get {
            Store.defaults.data(forKey: "waiting").flatMap { try? JSONDecoder().decode(Waiting.self, from: $0) } ?? Waiting()
        }
        set { Store.defaults.set(try? JSONEncoder().encode(newValue), forKey: "waiting") }
    }

    /// Takes away the notifications of questions that are closed.
    static func tidy(open: [String]?, keys: PushKeys?) async {
        guard let open else { return }
        let center = UNUserNotificationCenter.current()
        let closed = await center.deliveredNotifications().compactMap { shown -> String? in
            guard let tag = Message(userInfo: shown.request.content.userInfo, keys: keys)?.tag else { return nil }
            return open.contains(tag) ? nil : shown.request.identifier
        }
        if !closed.isEmpty { center.removeDeliveredNotifications(withIdentifiers: closed) }
    }
}
