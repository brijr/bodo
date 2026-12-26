import UserNotifications

extension Message {
    /// The notification with its own words, number and buttons, in place of the plain one Apple carried.
    func content(from plain: UNNotificationContent, number: Int) -> UNMutableNotificationContent {
        let content = plain.mutableCopy() as! UNMutableNotificationContent
        content.title = title ?? plain.title
        content.body = body ?? plain.body
        content.categoryIdentifier = answers?.category.identifier ?? ""
        if count != nil { content.badge = number as NSNumber }
        return content
    }

    /// The same, with its buttons made known and the notifications of closed questions gone.
    func unwrapped(from plain: UNNotificationContent, keys: PushKeys?) async -> UNNotificationContent {
        var waiting = Waiting.saved
        if let count {
            waiting.heard(count: count, open: open)
            Waiting.saved = waiting
        }
        await Waiting.tidy(open: open, keys: keys)
        await answers?.register()
        return content(from: plain, number: waiting.number)
    }
}

extension Message.Answers {
    /// Along with the buttons of what is still on the screen.
    func register() async {
        let center = UNUserNotificationCenter.current()
        let shown = Set(await center.deliveredNotifications().map(\.request.content.categoryIdentifier))
        let kept = await center.notificationCategories().filter { shown.contains($0.identifier) && $0.identifier != category.identifier }
        center.setNotificationCategories(kept.union([category]))
        // Asking for them again is the only way to know they are in before it shows
        _ = await center.notificationCategories()
    }
}
