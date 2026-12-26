import CryptoKit
import Foundation
import UserNotifications

/// What Bodo sends: a question, or only what still waits when it has no words. The other side is
/// `AppMessage` in src/server/push.ts.
struct Message: Codable, Equatable, Sendable {
    var title: String?
    var body: String?
    /// The card on the board.
    var item: String?
    /// What `open` calls it.
    var tag: String?
    var count: Int?
    /// Every question that waits. Left out when there are too many to fit.
    var open: [String]?
    var answers: Answers?

    struct Answers: Codable, Equatable, Sendable {
        var to: Target
        var choices: [String]
        /// Only once the phone knows it is you.
        var unlock: Bool
    }

    /// Nil when it is something else, or can't be read on this phone.
    init?(userInfo: [AnyHashable: Any], keys: PushKeys?) {
        guard let keys, let text = userInfo["sealed"] as? String, let sealed = Data(base64Encoded: text),
            let plain = try? keys.open(sealed), let message = try? JSONDecoder().decode(Message.self, from: plain)
        else { return nil }
        self = message
    }
}

/// Where an answer goes and what was on the board when it was asked, as `AnswerTarget` in
/// src/shared/answer.ts has it. It goes back as it came, so Bodo can turn down an answer that is late.
struct Target: Codable, Equatable, Sendable {
    enum Kind: String, Codable { case post, question = "t3-question", request = "t3-request" }
    struct Seen: Codable, Equatable, Sendable {
        var card: String?
        var replies: [String]
        var open: Bool?
    }

    var kind: Kind
    var postId: String?
    var resolve: Bool?
    var host: String?
    var runId: String?
    var waitName: String?
    var threadId: String?
    var seen: Seen?
}

// MARK: Buttons

extension Message.Answers {
    static let reply = "reply"
    private static let choice = "choice:"

    /// A button for each choice, and one to write or dictate something else.
    var actions: [UNNotificationAction] {
        let options: UNNotificationActionOptions = unlock ? .authenticationRequired : []
        let buttons = choices.enumerated().map {
            UNNotificationAction(identifier: "\(Self.choice)\($0.offset)", title: $0.element, options: options)
        }
        return buttons + [
            UNTextInputNotificationAction(
                identifier: Self.reply, title: "Reply…", options: options,
                textInputButtonTitle: "Send", textInputPlaceholder: "Your answer")
        ]
    }

    /// iOS ties buttons to a kind of notification, so each set of them is a kind of its own.
    var category: UNNotificationCategory {
        let digest = SHA256.hash(data: Data((choices + ["\(unlock)"]).joined(separator: "\n").utf8))
        return UNNotificationCategory(
            identifier: "answers:" + digest.prefix(8).map { String(format: "%02x", $0) }.joined(),
            actions: actions, intentIdentifiers: [],
            hiddenPreviewsBodyPlaceholder: "Has a question for you.")
    }

    /// What was answered with a button, or nil when it wasn't one of these.
    func text(for response: UNNotificationResponse) -> String? {
        if let typed = response as? UNTextInputNotificationResponse {
            return text(action: typed.actionIdentifier, typed: typed.userText)
        }
        return text(action: response.actionIdentifier)
    }

    func text(action: String, typed: String = "") -> String? {
        if action == Self.reply {
            let typed = typed.trimmingCharacters(in: .whitespacesAndNewlines)
            return typed.isEmpty ? nil : typed
        }
        guard action.hasPrefix(Self.choice), let index = Int(action.dropFirst(Self.choice.count)),
            choices.indices.contains(index)
        else { return nil }
        return choices[index]
    }
}
