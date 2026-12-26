import SwiftUI

@main
struct BodoApp: App {
    @UIApplicationDelegateAdaptor private var delegate: AppDelegate

    var body: some Scene {
        WindowGroup {
            RootView(app: delegate.app)
        }
    }
}

struct RootView: View {
    @Bindable var app: AppModel
    @Environment(\.scenePhase) private var phase

    var body: some View {
        Group {
            if let page = app.page {
                PageView(page: page) { app.changing = true }
            } else {
                SetupView(app: app)
            }
        }
        .sheet(isPresented: $app.changing) { SetupView(app: app, current: app.page?.board) }
        .preferredColorScheme(app.scheme)
        .onOpenURL { app.open($0) }
        .onChange(of: phase, initial: true) {
            if phase == .active { app.becameActive() }
        }
    }
}

/// What the parts of the app share.
@MainActor @Observable
final class AppModel {
    private(set) var page: Page?
    /// The sheet to change the address is open.
    var changing = false
    /// An address from a link. Nothing happens with it until you tap Connect.
    var offered: String?
    private(set) var scheme: ColorScheme?

    @ObservationIgnored let alerts = Alerts()
    @ObservationIgnored let answers = Answers()
    /// The question a tapped notification is about, until the page asks for it.
    @ObservationIgnored private var item: String?

    init() {
        scheme = Self.scheme(Store.defaults.string(forKey: "theme"))
        if let board = Store.board { page = Page(board: board, bridge: Bridge(app: self)) }
    }

    func connect(to board: URL) {
        changing = false
        offered = nil
        guard board != page?.board else { return }
        if let old = page?.board { alerts.forget(old) }
        Store.board = board
        Waiting.saved = Waiting()
        SavedPage.remove()
        let page = Page(board: board, bridge: Bridge(app: self))
        self.page = page
        page.open()
        answers.boardChanged()
    }

    /// `bodo://connect?url=…`, which a board's Settings can show.
    func open(_ link: URL) {
        let query = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems
        guard link.host() == "connect", let url = query?.first(where: { $0.name == "url" })?.value,
            let board = Bodo.addresses(from: url).first, board != page?.board
        else { return }
        offered = board.absoluteString
        if page != nil { changing = true }
    }

    func becameActive() {
        page?.open()
        page?.nudge()
        Task {
            // Otherwise the page takes them over, and shows them
            if page?.isShown != true { await answers.flush() }
            await alerts.refresh()
        }
    }

    // MARK: For the page

    func show(item: String?) {
        guard let item else { return }
        self.item = item
        page?.nudge()
    }

    func take() async -> Handover {
        // Woken for a notification, the page is stopped again before it could send anything
        guard UIApplication.shared.applicationState == .active else { return Handover(item: nil, answers: []) }
        defer { item = nil }
        return Handover(item: item, answers: await answers.queue.waiting)
    }

    func use(theme: String?) {
        Store.defaults.set(theme, forKey: "theme")
        scheme = Self.scheme(theme)
    }

    private static func scheme(_ theme: String?) -> ColorScheme? {
        switch theme {
        case "light": .light
        case "dark": .dark
        default: nil
        }
    }
}

struct Handover: Encodable {
    var item: String?
    var answers: [Answer]
}
