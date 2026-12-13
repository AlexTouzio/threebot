import SwiftUI
import ThreebotCore
import UIKit

/// The native panel: switch Bot, share the open Bot, and settings. The page stays the app.
@MainActor
struct ControlPanel: View {
    let web: WebController
    let bots: BotSwitcher
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    var body: some View {
        NavigationStack {
            List {
                if let share = web.shareURL {
                    let name = web.currentBot.flatMap(bots.name(of:)) ?? "this Bot"
                    Section {
                        ShareLink(item: share, subject: Text(name)) {
                            Label("Share \(name)", systemImage: "square.and.arrow.up")
                        }
                        CopyLinkButton(url: share)
                    }
                }
                Section("Bots") { botRows }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search Bots")
            .refreshable { await bots.refresh() }
            .navigationTitle("Threebot")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    NavigationLink { SettingsView(web: web, closePanel: { dismiss() }) } label: { Image(systemName: "gearshape") }
                        .accessibilityLabel("Settings")
                }
                ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } }
            }
            .task { await bots.refresh() }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder private var botRows: some View {
        let shown = BotDirectory.search(bots.bots, query: query)
        switch bots.state {
        case .idle where bots.bots.isEmpty, .loading where bots.bots.isEmpty:
            HStack { Spacer(); ProgressView(); Spacer() }
        case .signedOut:
            Text("Sign in on the Threebot page, then come back to switch Bots here.")
                .foregroundStyle(.secondary)
        case .failed(let message) where bots.bots.isEmpty:
            VStack(alignment: .leading, spacing: 8) {
                Text(message).foregroundStyle(.secondary)
                Button("Try Again") { Task { await bots.refresh() } }
            }
        default:
            if shown.isEmpty {
                Text(query.isEmpty ? "No Bots yet." : "No Bots match “\(query)”.").foregroundStyle(.secondary)
            }
            ForEach(shown) { bot in
                Button {
                    web.open(bot: bot.slug)
                    dismiss()
                } label: {
                    BotRow(bot: bot, avatar: bots.avatars[bot.slug], isCurrent: bot.slug == web.currentBot)
                }
                .task { await bots.loadAvatar(for: bot.slug) }
                .contextMenu {
                    if let link = BotLink.url(for: bot.slug, on: web.origin) {
                        ShareLink(item: link, subject: Text(bot.name)) { Label("Share", systemImage: "square.and.arrow.up") }
                        CopyLinkButton(url: link)
                    }
                }
            }
        }
    }
}

struct BotRow: View {
    let bot: BotSummary
    let avatar: UIImage?
    let isCurrent: Bool

    var body: some View {
        HStack(spacing: 12) {
            Group {
                if let avatar {
                    Image(uiImage: avatar).resizable().scaledToFit()
                } else {
                    Text(bot.initial).font(.headline).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .background(Color(uiColor: .secondarySystemFill), in: Circle())
                }
            }
            .frame(width: 36, height: 36)
            .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(bot.name).foregroundStyle(.primary)
                if !bot.label.isEmpty {
                    Text(bot.label).font(.subheadline).foregroundStyle(.secondary)
                }
            }
            Spacer()
            if bot.hidden {
                Image(systemName: "eye.slash").foregroundStyle(.tertiary).accessibilityLabel("Hidden")
            }
            if isCurrent {
                Image(systemName: "checkmark").foregroundStyle(.tint).accessibilityLabel("Open")
            }
        }
        .contentShape(Rectangle())
    }
}

struct CopyLinkButton: View {
    let url: URL
    var body: some View {
        Button {
            UIPasteboard.general.url = url
        } label: {
            Label("Copy Link", systemImage: "link")
        }
    }
}

@MainActor
struct SettingsView: View {
    let web: WebController
    /// Closes the whole panel; this view's own `dismiss` would only go back to the Bot list.
    let closePanel: () -> Void
    @Environment(AppModel.self) private var model

    private var version: String {
        let info = Bundle.main.infoDictionary
        return "\(info?["CFBundleShortVersionString"] as? String ?? "?") (\(info?["CFBundleVersion"] as? String ?? "?"))"
    }

    var body: some View {
        Form {
            Section("Server") {
                LabeledContent("Address", value: web.origin.displayName)
                Button("Reload Page") {
                    web.reload()
                    closePanel()
                }
                Button("Change Server…") { model.changeServer() }
            }
            Section {
                Link(destination: web.origin.url) { Label("Open in Safari", systemImage: "safari") }
            } header: {
                Text("Notifications")
            } footer: {
                Text("""
                iOS delivers Threebot’s notifications only to its Home Screen web app, not to apps that show web pages. \
                To be notified when this app is closed, open Threebot in Safari, tap Share › Add to Home Screen, open it \
                from the Home Screen, sign in and turn on notifications in its settings. Both show the same Bots.
                """)
            }
            Section("About") {
                LabeledContent("Version", value: version)
            }
        }
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
    }
}
