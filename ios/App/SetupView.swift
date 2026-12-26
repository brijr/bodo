import SwiftUI

/// Asks where Bodo is.
struct SetupView: View {
    let app: AppModel
    /// The one to change, if there is one already.
    var current: URL?

    @State private var address = ""
    @State private var problem: String?
    @State private var checking = false
    @FocusState private var typing: Bool
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text(current == nil ? "Bodo" : "Change address").font(.largeTitle.bold())
                    Text("Type the address where you open Bodo in a browser.")
                        .foregroundStyle(.secondary)
                        .padding(.top, 6)
                    TextField("Address", text: $address, prompt: Text(verbatim: "bodo.example.ts.net"))
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.go)
                        .focused($typing)
                        .onSubmit(connect)
                        .padding(.horizontal, 14)
                        .frame(minHeight: 50)
                        .background(.fill.tertiary, in: .rect(cornerRadius: 12))
                        .padding(.top, 24)
                    if let problem {
                        Text(problem).font(.callout).foregroundStyle(.red).padding(.top, 10)
                    }
                    Button(action: connect) {
                        // Keeps its size while it looks
                        Text("Connect").opacity(checking ? 0 : 1)
                            .overlay { if checking { ProgressView() } }
                            .frame(maxWidth: .infinity, minHeight: 34)
                    }
                    .buttonStyle(.borderedProminent)
                    .buttonBorderShape(.roundedRectangle(radius: 12))
                    .foregroundStyle(Color(.background))
                    .controlSize(.regular)
                    .padding(.top, 16)
                }
                .frame(maxWidth: 480, alignment: .leading)
                .padding(.horizontal, 20)
                .padding(.top, current == nil ? 48 : 8)
            }
            .scrollBounceBehavior(.basedOnSize)
            // The board's own, which comes next
            .background(current == nil ? Color(.background) : .clear)
            .toolbar {
                if current != nil {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                }
            }
        }
        .onAppear {
            address = app.offered ?? current?.absoluteString ?? ""
            typing = address.isEmpty
        }
        .onChange(of: app.offered) { _, offered in address = offered ?? address }
        .onChange(of: address) { problem = nil }
        .onDisappear { app.offered = nil }
    }

    private func connect() {
        guard !checking else { return }
        guard !address.trimmingCharacters(in: .whitespaces).isEmpty else { return typing = true }
        checking = true
        problem = nil
        Task {
            defer { checking = false }
            var found = Bodo.Check.nothing
            for board in Bodo.addresses(from: address) {
                switch await Bodo(url: board).check() {
                case .bodo: return app.connect(to: board)
                case .somethingElse: found = .somethingElse
                case .nothing: break
                }
            }
            problem =
                found == .somethingElse
                ? "Something answers there, but it isn’t Bodo."
                : "Nothing answers there. Check that Tailscale is on, on this iPhone, and that the computer Bodo runs on is awake."
        }
    }
}
