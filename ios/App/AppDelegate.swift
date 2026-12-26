import UIKit
import UserNotifications

final class AppDelegate: NSObject, UIApplicationDelegate {
    let app = AppModel()

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        app.alerts.registered(.success(token.map { String(format: "%02x", $0) }.joined()))
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        app.alerts.registered(.failure(error))
    }

    /// Every notification wakes the app for a moment, and so does word that a question has closed.
    func application(_ application: UIApplication, didReceiveRemoteNotification info: [AnyHashable: Any]) async
        -> UIBackgroundFetchResult
    {
        await app.alerts.heard(info)
        await app.answers.flush()
        return .newData
    }

    func application(
        _ application: UIApplication, handleEventsForBackgroundURLSession id: String,
        completionHandler done: @escaping () -> Void
    ) {
        app.answers.whenDelivered = done
    }
}

extension AppDelegate: UNUserNotificationCenterDelegate {
    /// The board shows a question itself while Bodo is open.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
        withCompletionHandler show: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let message = Message(userInfo: notification.request.content.userInfo, keys: PushKeys.saved())
        show(message?.item == nil ? [.banner, .list, .sound] : [])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
        withCompletionHandler done: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let message = Message(userInfo: info, keys: PushKeys.saved())
        let text = message?.answers?.text(for: response)
        let item = message?.item ?? info["item"] as? String
        nonisolated(unsafe) let done = done
        Task { @MainActor in
            if let text, let message, let to = message.answers?.to {
                await app.answers.give(Answer(text: text, message: message, to: to))
            } else {
                app.show(item: item)
            }
            done()
        }
    }
}
