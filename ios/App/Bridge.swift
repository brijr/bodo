import UIKit
import WebKit

/// Answers what the page asks of the app. The other side is src/web/native.ts.
@MainActor
final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
    private weak var app: AppModel?
    private let light = UIImpactFeedbackGenerator(style: .light)
    private let medium = UIImpactFeedbackGenerator(style: .medium)

    init(app: AppModel) {
        self.app = app
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        // Only the board itself, not something it shows
        guard let app, message.frameInfo.isMainFrame, message.frameInfo.securityOrigin.host == app.page?.board.host(),
            let body = message.body as? [String: Any], let name = body["name"] as? String
        else { return (nil, "Not for this page.") }
        do {
            return (try await answer(name, body, app), nil)
        } catch {
            return (nil, error.localizedDescription)
        }
    }

    private func answer(_ name: String, _ body: [String: Any], _ app: AppModel) async throws -> Any? {
        switch name {
        case "tap":
            (body["kind"] as? String == "medium" ? medium : light).impactOccurred()
        case "theme":
            app.use(theme: body["theme"] as? String)
        case "badge":
            await app.alerts.use(count: body["count"] as? Int ?? 0)
        case "alerts":
            let showQuestion = body["showQuestion"] as? Bool ?? true
            switch body["on"] as? Bool {
            case true?: try await app.alerts.turnOn(showQuestion: showQuestion)
            case false?: try await app.alerts.turnOff()
            case nil: return ["on": await app.alerts.check(showQuestion: showQuestion)]
            }
        case "alerts-test":
            try await app.alerts.test()
        case "take":
            return try JSONSerialization.jsonObject(with: JSONEncoder().encode(await app.take()))
        case "took":
            await app.answers.handedOver(Set(body["keys"] as? [String] ?? []))
        case "change-board":
            app.changing = true
        default:
            break
        }
        return nil
    }
}
