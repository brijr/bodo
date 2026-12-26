import UserNotifications

/// iOS hands every notification to this before showing it. What came through Apple only says that
/// Bodo has a question. If this fails or takes too long, that is what shows.
final class NotificationService: UNNotificationServiceExtension {
    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler show: @escaping (UNNotificationContent) -> Void
    ) {
        let keys = PushKeys.saved()
        guard let message = Message(userInfo: request.content.userInfo, keys: keys) else { return show(request.content) }
        // Used once, when the rest is done
        nonisolated(unsafe) let (plain, showIt) = (request.content, show)
        Task { showIt(await message.unwrapped(from: plain, keys: keys)) }
    }
}
