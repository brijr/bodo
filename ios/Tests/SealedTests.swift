import Foundation
import Testing

/// sealed.json comes from Bodo's own side, where tests/apple.test.ts holds it to the same file.
private struct Fixture: Decodable {
    struct Phone: Decodable { var privateKey, publicKey, auth: String }
    var phone: Phone
    var message: Message
    var sealed: String

    static func load() throws -> Fixture {
        let url = try #require(Bundle(for: Marker.self).url(forResource: "sealed", withExtension: "json"))
        return try JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url))
    }

    func keys() throws -> PushKeys {
        try PushKeys(privateKey: #require(Data(base64URL: phone.privateKey)), auth: #require(Data(base64URL: phone.auth)))
    }
}
private final class Marker {}

extension Data {
    init?(base64URL text: String) {
        let plain = text.replacing("-", with: "+").replacing("_", with: "/")
        self.init(base64Encoded: plain + String(repeating: "=", count: (4 - plain.count % 4) % 4))
    }
}

@Test func `what Bodo scrambles, the phone reads`() throws {
    let fixture = try Fixture.load()
    let keys = try fixture.keys()
    #expect(keys.publicKey == Data(base64URL: fixture.phone.publicKey))
    let sealed = try #require(Data(base64URL: fixture.sealed))
    let message = try #require(Message(userInfo: ["sealed": sealed.base64EncodedString()], keys: keys))
    #expect(message == fixture.message)
    #expect(message.body == "Ship “dark mode” today? 🌙\nShip it / Hold")
    #expect(message.answers?.to.seen == Target.Seen(replies: ["rep_1"], open: true))
}

@Test func `the example from the standard`() throws {
    // RFC 8291, section 5
    let keys = try PushKeys(
        privateKey: #require(Data(base64URL: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94")),
        auth: #require(Data(base64URL: "BTBZMqHH6r4Tts7J_aSIgg"))
    )
    let sealed = try #require(Data(base64URL:
        "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"))
    #expect(String(decoding: try keys.open(sealed), as: UTF8.self) == "When I grow up, I want to be a watermelon")
}

@Test func `anything else is left alone, so the plain words show`() throws {
    let fixture = try Fixture.load()
    var sealed = try #require(Data(base64URL: fixture.sealed))
    let read = { (data: Data, keys: PushKeys?) in Message(userInfo: ["sealed": data.base64EncodedString()], keys: keys) }
    #expect(read(sealed, nil) == nil)
    // Somebody else's
    #expect(read(sealed, PushKeys()) == nil)
    #expect(read(sealed.prefix(90), try fixture.keys()) == nil)
    #expect(read(Data(), try fixture.keys()) == nil)
    #expect(Message(userInfo: [:], keys: try fixture.keys()) == nil)
    sealed[sealed.count - 1] ^= 1
    #expect(read(sealed, try fixture.keys()) == nil)
}

@Test func `the number on the icon counts what you answered here at once`() {
    var waiting = Waiting(count: 3, open: ["a", "b", "c"])
    waiting.answered.insert("a")
    #expect(waiting.number == 2)
    // Bodo doesn't have it yet, and one more came
    waiting.heard(count: 4, open: ["a", "b", "c", "d"])
    #expect(waiting.number == 3)
    // Now it does
    waiting.heard(count: 3, open: ["b", "c", "d"])
    #expect(waiting.number == 3)
    #expect(waiting.answered.isEmpty)
    // Too many to name
    waiting.answered.insert("b")
    waiting.heard(count: 90, open: nil)
    #expect(waiting.number == 89)
}
