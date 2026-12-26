import Foundation

/// Talks to the board, as its page does.
struct Bodo: Sendable {
    let url: URL
    var session = URLSession.shared

    struct Failure: LocalizedError {
        var errorDescription: String?
    }

    /// Turns what someone types into the addresses it could mean, best first.
    static func addresses(from typed: String) -> [URL] {
        let typed = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        let whole = typed.contains("://") ? [typed] : ["https://\(typed)", "http://\(typed)"]
        return whole.compactMap { text in
            guard let parts = URLComponents(string: text), ["http", "https"].contains(parts.scheme?.lowercased()),
                let host = parts.host, !host.isEmpty
            else { return nil }
            var root = URLComponents()
            root.scheme = parts.scheme?.lowercased()
            root.host = host.lowercased()
            root.port = parts.port
            root.path = "/"
            return root.url
        }
    }

    enum Check { case bodo, somethingElse, nothing }

    func check() async -> Check {
        struct Health: Decodable {
            var ok: Bool
            var mcpUrl: String
        }
        guard let (data, _) = try? await session.data(for: request("api/health", wait: 10)) else { return .nothing }
        guard let health = try? JSONDecoder().decode(Health.self, from: data), health.ok, health.mcpUrl.hasSuffix("/mcp")
        else { return .somethingElse }
        return .bodo
    }

    // MARK: Answers

    /// What the page sends too: `sendAnswer` in src/web/api.ts.
    struct Sending: Encodable {
        struct Choice: Encodable { var choice: String }
        var key: String
        var seen: Target.Seen?
        var message: String?
        var author: String?
        var source: String?
        var resolve: Bool?
        var action: String?
        var host: String?
        var threadId: String?
        var runId: String?
        var waitName: String?
        var value: Choice?
    }

    static func sending(_ answer: Answer) -> (path: String, body: Sending) {
        let to = answer.to
        var body = Sending(key: answer.key, seen: to.seen)
        switch to.kind {
        case .post:
            body.message = answer.text
            body.author = "you"
            body.source = "human"
            body.resolve = to.resolve ?? true
            return ("api/posts/\(to.postId ?? "")/replies", body)
        case .question:
            body.action = "signal"
            body.runId = to.runId
            body.waitName = to.waitName
            body.value = .init(choice: answer.text)
        case .request:
            body.action = "send"
            body.threadId = to.threadId
            body.message = answer.text
        }
        body.host = to.host
        return ("api/t3/action", body)
    }

    func send(_ answer: Answer, wait: TimeInterval = 12) async -> Heard {
        do {
            let (data, response) = try await session.data(for: posting(answer, wait: wait))
            return Self.heard(response, data)
        } catch {
            return .unreachable
        }
    }

    func posting(_ answer: Answer, wait: TimeInterval = 60) throws -> URLRequest {
        let (path, body) = Self.sending(answer)
        return try request(path, "POST", body, wait: wait)
    }

    static func heard(_ response: URLResponse, _ data: Data) -> Heard {
        struct Said: Decodable { var error: String? }
        guard let http = response as? HTTPURLResponse else { return .unreachable }
        if (200..<300).contains(http.statusCode) { return .sent }
        let said = try? JSONDecoder().decode(Said.self, from: data)
        // From anything but Bodo this means that Bodo isn't there. Its own say why
        if (502...504).contains(http.statusCode), said == nil { return .unreachable }
        return .refused(said?.error ?? "Bodo turned it down (\(http.statusCode)).")
    }

    func wasSent(_ answer: Answer) async -> Bool? {
        struct Arrived: Decodable { var sent: Bool }
        guard let (data, _) = try? await session.data(for: request("api/sent/\(answer.key)")) else { return nil }
        return (try? JSONDecoder().decode(Arrived.self, from: data))?.sent
    }

    // MARK: Notifications

    struct Open: Decodable {
        var count: Int
        var open: [String]
    }

    func waiting() async throws -> Open {
        try JSONDecoder().decode(Open.self, from: await data(for: request("api/push/waiting")))
    }

    struct Phone: Encodable {
        struct Keys: Encodable {
            var p256dh: String
            var auth: String
        }
        var endpoint: String
        var topic: String?
        var keys: Keys?
        var showQuestion: Bool?
    }

    /// Whether it has a key from Apple.
    func reachesApp() async throws -> Bool {
        struct Push: Decodable { var app: Bool? }
        return try JSONDecoder().decode(Push.self, from: await data(for: request("api/push"))).app ?? false
    }

    func subscribe(_ phone: Phone) async throws {
        _ = try await data(for: request("api/push/subscription", "POST", phone))
    }

    func unsubscribe(_ phone: Phone) async throws {
        _ = try await data(for: request("api/push/subscription", "DELETE", phone))
    }

    func test(_ phone: Phone) async throws {
        _ = try await data(for: request("api/push/test", "POST", phone, wait: 25))
    }

    // MARK: The page

    /// The whole app in one page, or nil when it is still the one called `tag`.
    func page(newerThan tag: String?) async throws -> (html: Data, tag: String?)? {
        var get = request("app.html", wait: 20)
        if let tag { get.setValue(tag, forHTTPHeaderField: "If-None-Match") }
        let (data, response) = try await session.data(for: get)
        guard let http = response as? HTTPURLResponse else { return nil }
        if http.statusCode == 304 { return nil }
        guard http.statusCode == 200, http.mimeType == "text/html" else {
            throw Failure(errorDescription: "Bodo on your computer is too old for this app. Update it there first.")
        }
        return (data, http.value(forHTTPHeaderField: "ETag"))
    }

    // MARK: -

    private func data(for request: URLRequest) async throws -> Data {
        let answer: (Data, URLResponse)
        do {
            answer = try await session.data(for: request)
        } catch {
            throw Failure(errorDescription: "Could not reach Bodo.")
        }
        if case .refused(let why) = Self.heard(answer.1, answer.0) { throw Failure(errorDescription: why) }
        guard (answer.1 as? HTTPURLResponse)?.statusCode ?? 0 < 300 else { throw Failure(errorDescription: "Could not reach Bodo.") }
        return answer.0
    }

    private func request(_ path: String, wait: TimeInterval = 12) -> URLRequest {
        var request = URLRequest(url: url.appending(path: path), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: wait)
        // How Bodo knows that this is you on the board, and not an agent
        var origin = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        origin.path = ""
        request.setValue(origin.string, forHTTPHeaderField: "Origin")
        return request
    }

    private func request(_ path: String, _ method: String, _ body: some Encodable, wait: TimeInterval = 12) throws -> URLRequest {
        var request = request(path, wait: wait)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        return request
    }
}
