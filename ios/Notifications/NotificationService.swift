import UserNotifications

/// iOS hands every notification to this before showing it. What came through Apple only says that
/// Bodo has a question. If this fails or takes too long, that is what shows.
final class NotificationService: UNNotificationServiceExtension {
    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler show: @escaping (UNNotificationContent) -> Void
    ) {
        let keys = PushKeys.saved()
        guard let message = Message(userInfo: request.content.userInfo, keys: keys),
            let content = request.content.mutableCopy() as? UNMutableNotificationContent
        else { return show(request.content) }

        var waiting = Waiting.saved
        if let count = message.count {
            waiting.heard(count: count, open: message.open)
            Waiting.saved = waiting
            content.badge = waiting.number as NSNumber
        }
        content.title = message.title ?? content.title
        content.body = message.body ?? content.body
        content.categoryIdentifier = message.answers?.category.identifier ?? ""

        // Used once, when the rest is done
        nonisolated(unsafe) let (ready, showIt) = (content, show)
        Task {
            await Waiting.tidy(open: message.open, keys: keys)
            await message.answers?.register()
            showIt(ready)
        }
    }
}

extension Message.Answers {
    /// Makes the buttons known, along with those of what is still on the screen.
    func register() async {
        let center = UNUserNotificationCenter.current()
        let shown = Set(await center.deliveredNotifications().map(\.request.content.categoryIdentifier))
        let kept = await center.notificationCategories().filter { shown.contains($0.identifier) }
        center.setNotificationCategories(kept.filter { $0.identifier != category.identifier }.union([category]))
        // Asking for them again is the only way to know they are in before it shows
        _ = await center.notificationCategories()
    }
}
