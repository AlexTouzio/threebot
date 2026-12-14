import SwiftUI
import ThreebotCore

/// Asks for the gateway's address, checks it is a Threebot gateway, and saves it.
@MainActor
struct SetupView: View {
    @Environment(AppModel.self) private var model
    @State private var address: String
    @State private var checking = false
    @State private var problem: String?
    /// The last check could not reach the address (offline, Tailscale off): it may still be right.
    @State private var unreachable: GatewayOrigin?
    @FocusState private var focused: Bool

    init(initialAddress: String) {
        _address = State(initialValue: initialAddress)
    }

    private var hint: String {
        var text = "The address you open Threebot at in a browser, such as its Tailscale or Cloudflare address. It must use https."
        if AppModel.allowInsecureLoopback {
            text += " This development build also accepts http://127.0.0.1:3780 for a gateway on the Mac running the Simulator."
        }
        return text
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("bot.example.com", text: $address)
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.go)
                        .focused($focused)
                        .onSubmit(connect)
                        .onChange(of: address) { problem = nil; unreachable = nil }
                } header: {
                    Text("Threebot address")
                } footer: {
                    if let problem {
                        Text(problem).foregroundStyle(.red)
                    } else {
                        Text(hint)
                    }
                }
                Section {
                    Button(action: connect) {
                        HStack {
                            Text(checking ? "Checking…" : "Connect")
                            if checking { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(checking || address.trimmingCharacters(in: .whitespaces).isEmpty)
                    if let unreachable, !checking {
                        Button("Use This Address Anyway") { model.connect(unreachable) }
                    }
                }
            }
            .navigationTitle("Connect to Threebot")
            .toolbar {
                if model.web != nil {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { model.cancelChangingServer() } }
                }
            }
            .onAppear { focused = address.isEmpty }
        }
    }

    private func connect() {
        guard !checking else { return }
        let origin: GatewayOrigin
        do {
            origin = try GatewayOrigin.parse(address, allowInsecureLoopback: AppModel.allowInsecureLoopback)
        } catch {
            problem = (error as? GatewayOrigin.Problem)?.message ?? error.localizedDescription
            return
        }
        checking = true
        problem = nil
        unreachable = nil
        Task {
            defer { checking = false }
            do {
                _ = try await GatewayClient(origin: origin).probe()
                model.connect(origin)
            } catch let failure as GatewayClient.Failure {
                problem = failure.message
                if case .unreachable = failure { unreachable = origin }
            } catch {
                problem = error.localizedDescription
            }
        }
    }
}
