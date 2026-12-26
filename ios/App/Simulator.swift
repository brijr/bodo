#if targetEnvironment(simulator)
import UIKit
import UserNotifications

/// `simctl push` shows a notification as it is and then wakes the app as if for a background fetch. The
/// helper that unscrambles it is left out, so the app does that here. A phone has none of this.
extension AppDelegate {
    func application(_ application: UIApplication, performFetchWithCompletionHandler done: @escaping (UIBackgroundFetchResult) -> Void) {
        Task {
            try? await Task.sleep(for: .milliseconds(300))
            await unwrapAll()
            await app.alerts.refresh()
            await app.answers.flush()
            done(.newData)
        }
    }

    private func unwrapAll() async {
        let keys = PushKeys.saved()
        let center = UNUserNotificationCenter.current()
        for shown in await center.deliveredNotifications().sorted(by: { $0.date < $1.date }) {
            let (id, plain) = (shown.request.identifier, shown.request.content)
            guard let message = Message(userInfo: plain.userInfo, keys: keys), message.title != nil else { continue }
            let name = message.tag ?? "test"
            if id == name { continue }
            let content = await message.unwrapped(from: plain, keys: keys)
            center.removeDeliveredNotifications(withIdentifiers: [id])
            try? await center.add(UNNotificationRequest(identifier: name, content: content, trigger: nil))
        }
    }
}
#endif
