import SwiftUI
import UIKit
import UniformTypeIdentifiers

private enum PatchPackagePickerPolicy {
    static let packageType = UTType(filenameExtension: "3105") ?? .data
    static let allowedContentTypes: [UTType] = [packageType, .data]
    static let copiesSelectedDocument = true
}

extension Notification.Name {
    /// Posted whenever a patch is applied or restored so every row stays in sync.
    static let patchActivationDidChange = Notification.Name("mrcy.patchActivationDidChange")
}

enum AppLinks {
    /// Official WhatsApp channel.
    static let whatsAppChannel = URL(string: "https://chat.whatsapp.com/IsV6DwhPkeJH40vC17XJV2?s=cl&p=i&iam=2")!
    /// WhatsApp group invite (same invite link unless a separate group link is provided).
    static let whatsAppGroup = URL(string: "https://chat.whatsapp.com/IsV6DwhPkeJH40vC17XJV2?s=cl&p=i&iam=2")!
}

enum PanelTab: String, CaseIterable, Identifiable {
    // Order defines the bottom tab bar: AIM | HOLOGRAM | SKIN MOD | MORE | COMPATIBILITY
    case aim, hologram, skin, more, compatibility

    var id: String { rawValue }

    var title: String {
        switch self {
        case .aim: return "AIM"
        case .hologram: return "HOLOGRAM"
        case .skin: return "SKIN MOD"
        case .compatibility: return "COMPATIBILITY"
        case .more: return "MORE"
        }
    }

    var symbol: String {
        switch self {
        case .aim: return "scope"
        case .hologram: return "viewfinder"
        case .skin: return "sparkles"
        case .compatibility: return "iphone"
        case .more: return "ellipsis"
        }
    }

    var patchCategory: String? {
        switch self {
        case .aim: return "aim"
        case .hologram: return "hologram"
        case .skin: return "skin"
        default: return nil
        }
    }

    var categoryTitle: String {
        switch self {
        case .aim: return "AIM"
        case .hologram: return "HOLOGRAM"
        case .skin: return "SKIN MOD"
        default: return title
        }
    }

    var onlineSubtitle: String {
        "ONLINE \(categoryTitle) PATCHES"
    }
}

/// Main panel: online patches from the Admin Dashboard + local library,
/// organised by category tabs like the reference design.
struct PatchProjectsView: View {
    @Environment(\.appLanguage) private var language
    @EnvironmentObject private var draftCoordinator: PatchDraftCoordinator
    @EnvironmentObject private var store: PatchProjectStore
    @EnvironmentObject private var appState: AppState
    @StateObject private var remote = RemotePatchService.shared
    @State private var selectedTab: PanelTab = .aim
    @State private var showCreate = false
    @State private var showImporter = false

    init() {
#if targetEnvironment(simulator)
        _showCreate = State(
            initialValue: ProcessInfo.processInfo.arguments.contains("--simulate-patch-editor")
        )
#endif
    }

    private var remoteForActiveTab: [RemotePatch] {
        guard let category = selectedTab.patchCategory else { return [] }
        return remote.patches.filter { $0.category.lowercased() == category }
    }

    private var localOnlyItems: [PatchLibraryItem] {
        let linked = Set(remote.patches.compactMap { remote.localProjectID(for: $0) })
        return store.items.filter { !linked.contains($0.id) }
    }

    private var activeSectionTitle: String {
        remoteForActiveTab.first?.displaySection ?? "FF NORMAL"
    }

    var body: some View {
        ZStack {
            AppBackground()

            ScrollView {
                VStack(spacing: 14) {
                    Text(selectedTab.title)
                        .font(.system(size: 30, weight: .heavy, design: .rounded))
                        .foregroundStyle(.white)
                        .padding(.top, 4)

                    coverCard

                    switch selectedTab {
                    case .compatibility:
                        compatibilityContent
                    case .more:
                        moreContent
                    default:
                        categoryContent
                    }

                    Text("DUAL PURPOSE • MRCY EXTERNAL")
                        .font(.system(size: 10, weight: .bold, design: .rounded))
                        .kerning(1.6)
                        .foregroundStyle(.white.opacity(0.32))
                        .padding(.top, 2)
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 18)
            }
            .refreshable { await remote.refresh() }
            .scrollDismissesKeyboard(.interactively)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { tabBar }
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(.hidden, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .navigationBarLeading) {
                MRCYLogoMark(size: 30)
            }
            ToolbarItem(placement: .navigationBarTrailing) {
                Menu {
                    Button {
                        showCreate = true
                    } label: {
                        Label(language.text("patch.new"), systemImage: "doc.badge.plus")
                    }
                    Button {
                        showImporter = true
                    } label: {
                        Label(language.text("patch.import"), systemImage: "square.and.arrow.down")
                    }
                    Button {
                        Task { await remote.refresh() }
                    } label: {
                        Label("Refresh online patches", systemImage: "arrow.clockwise")
                    }
                } label: {
                    if store.isBusy || remote.isLoading {
                        ProgressView()
                    } else {
                        Image(systemName: "plus.circle.fill")
                            .font(.title3)
                            .foregroundStyle(AppTheme.accent)
                    }
                }
                .accessibilityLabel(Text("Add patch"))
            }
        }
        .task { await remote.refresh() }
        .sheet(isPresented: $showImporter) { importerSheet }
        .sheet(isPresented: $showCreate) { editorSheet }
        .sheet(item: $draftCoordinator.request) { request in
            PatchProjectEditorView(
                existingProject: nil,
                passwordIsProtected: false,
                initialDraft: request.draft
            ) { project, password in
                store.create(project: project, password: password)
                draftCoordinator.clear()
            }
        }
        .onAppear { consumeExternalImport() }
        .onChange(of: draftCoordinator.importRequest?.id) { _ in
            consumeExternalImport()
        }
    }

    // MARK: - Cover (Dual Purpose + support details)

    private var coverCard: some View {
        Link(destination: AppLinks.whatsAppChannel) {
            HStack(spacing: 14) {
                MRCYLogoMark(size: 58)

                VStack(alignment: .leading, spacing: 3) {
                    Text("MRCY EXTERNAL")
                        .font(.system(size: 23, weight: .black, design: .rounded))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                    Text("OFFICIAL PANEL • iOS SUPPORTED")
                        .font(.system(size: 10.5, weight: .bold, design: .rounded))
                        .kerning(0.5)
                        .foregroundStyle(AppTheme.accent)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                    Text("WHATSAPP CHANNEL • 100% SAFE")
                        .font(.system(size: 10.5, weight: .bold, design: .rounded))
                        .kerning(0.5)
                        .foregroundStyle(AppTheme.accent)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                    Text("DUAL PURPOSE • iOS 17 – 27 • Trusted")
                        .font(.system(size: 11, weight: .semibold, design: .rounded))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                }

                Spacer(minLength: 4)

                ZStack {
                    Circle().fill(Color.black.opacity(0.55))
                    Circle().strokeBorder(AppTheme.accent.opacity(0.85), lineWidth: 1.5)
                    Image(systemName: "wifi")
                        .font(.system(size: 17, weight: .bold))
                        .foregroundStyle(AppTheme.accent)
                }
                .frame(width: 42, height: 42)
                .shadow(color: AppTheme.accent.opacity(0.5), radius: 8)
            }
            .appCard(padding: 12)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("Dual Purpose — Official panel, iOS supported, WhatsApp channel"))
    }

    // MARK: - Category content

    @ViewBuilder
    private var categoryContent: some View {
        HStack(spacing: 14) {
            AppRowIcon(systemName: selectedTab.symbol, symbolSize: 21, frameSize: 52)
            VStack(alignment: .leading, spacing: 3) {
                Text(selectedTab.categoryTitle)
                    .font(.system(size: 23, weight: .heavy, design: .rounded))
                    .foregroundStyle(.white)
                Text(selectedTab.onlineSubtitle)
                    .font(.system(size: 11, weight: .bold, design: .rounded))
                    .kerning(1.2)
                    .foregroundStyle(AppTheme.accent)
            }
            Spacer(minLength: 0)
        }
        .appCard(padding: 14)

        HStack(spacing: 7) {
            Image(systemName: "bolt.fill")
                .font(.system(size: 14, weight: .bold))
                .foregroundStyle(AppTheme.accent)
            Text(activeSectionTitle)
                .font(.system(size: 15, weight: .heavy, design: .rounded))
                .kerning(1)
                .foregroundStyle(AppTheme.accent)
            Spacer()
            Text("SELECT PATCH")
                .font(.system(size: 11, weight: .bold, design: .rounded))
                .kerning(1.4)
                .foregroundStyle(.secondary)
        }
        .padding(.horizontal, 4)
        .padding(.top, 2)

        if remoteForActiveTab.isEmpty && remote.isLoading {
            ProgressView()
                .padding(.vertical, 40)
        } else if remoteForActiveTab.isEmpty {
            emptyCategoryCard
        } else {
            VStack(spacing: 10) {
                ForEach(remoteForActiveTab) { patch in
                    PanelPatchRow(
                        patch: PanelPatch(
                            id: patch.id,
                            name: patch.name,
                            subtitle: patch.displaySubtitle,
                            remotePatch: patch,
                            localItem: remote.installedItem(for: patch, in: store.items)
                        )
                    )
                }
            }
        }

        if let error = remote.lastError {
            Text("Could not refresh online patches: \(error)")
                .font(.caption)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.top, 4)
        }
    }

    private var emptyCategoryCard: some View {
        VStack(spacing: 10) {
            AppRowIcon(systemName: "tray", symbolSize: 22, frameSize: 56)
            Text("No patches yet")
                .font(.system(.headline, design: .rounded).weight(.bold))
                .foregroundStyle(.white)
            Text("Patches added from the Admin Dashboard appear here automatically. Pull down or tap Refresh.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button {
                Task { await remote.refresh() }
            } label: {
                Label("Refresh", systemImage: "arrow.clockwise")
                    .font(.system(.subheadline, design: .rounded).weight(.bold))
            }
            .buttonStyle(.borderedProminent)
            .tint(AppTheme.accent)
        }
        .frame(maxWidth: .infinity)
        .appCard(padding: 22)
    }

    // MARK: - Compatibility tab

    @ViewBuilder
    private var compatibilityContent: some View {
        let version = AppInfo.versionTuple
        let supported = ExploitSupportPolicy.isSupported(
            major: version.major,
            minor: version.minor,
            patch: version.patch,
            build: AppInfo.osBuild
        )

        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                AppRowIcon(
                    systemName: supported ? "checkmark.shield.fill" : "exclamationmark.triangle.fill",
                    tint: supported ? AppTheme.accent : .orange,
                    symbolSize: 20,
                    frameSize: 48
                )
                VStack(alignment: .leading, spacing: 3) {
                    Text("THIS DEVICE")
                        .font(.system(size: 11, weight: .bold, design: .rounded))
                        .kerning(1.2)
                        .foregroundStyle(.secondary)
                    Text("iOS \(AppInfo.osVersion) (\(AppInfo.osBuild))")
                        .font(.system(size: 18, weight: .heavy, design: .rounded))
                        .foregroundStyle(.white)
                    Text(supported ? "iOS Supported • Verified build" : "This iOS build is not in the verified list")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(supported ? AppTheme.accent : .orange)
                }
                Spacer(minLength: 0)
            }

            Divider().overlay(AppTheme.accent.opacity(0.25))

            supportRow("iOS 17", "17.0 – 17.7.x (kernel exploit)")
            supportRow("iOS 18", "18.0 – 18.7.1 (kernel exploit)")
            supportRow("iOS 26", "26.0 – 26.6.1")
            supportRow("iOS 27", "Beta 1 – 4 (verified builds only)")
        }
        .appCard(padding: 16)

        // Official support links
        VStack(spacing: 10) {
            supportLinkRow(
                symbol: "bubble.left.and.bubble.right.fill",
                title: "Official WhatsApp Channel",
                subtitle: "Updates • Support • New Drops",
                url: AppLinks.whatsAppChannel
            )
            supportLinkRow(
                symbol: "person.3.fill",
                title: "WhatsApp Group",
                subtitle: "Community • Help • Discussion",
                url: AppLinks.whatsAppGroup
            )
        }

        VStack(alignment: .leading, spacing: 10) {
            Label("Official Support Info", systemImage: "info.circle.fill")
                .font(.system(.subheadline, design: .rounded).weight(.bold))
                .foregroundStyle(AppTheme.accent)
            supportInfo("Panel", "MRCY External — Dual Purpose")
            supportInfo("Patches", "\(remote.patches.count) online • \(store.items.count) installed")
            supportInfo("Support", "Official WhatsApp Channel & Group")
            supportInfo("Build", "iOS 17 – 27 • Enterprise sign required")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .appCard(padding: 16)

        VStack(alignment: .leading, spacing: 10) {
            Label("Support Notes", systemImage: "info.circle.fill")
                .font(.system(.subheadline, design: .rounded).weight(.bold))
                .foregroundStyle(AppTheme.accent)
            Text("• Device features need an enterprise-signed build.\n• iOS 17–18 kernel exploit is opt-in (manual button).\n• Turn a patch ON to apply it and OFF to restore the original files automatically.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .appCard(padding: 16)
    }

    private func supportRow(_ title: String, _ detail: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(title)
                .font(.system(size: 13, weight: .heavy, design: .rounded))
                .foregroundStyle(AppTheme.accent)
                .frame(width: 62, alignment: .leading)
            Text(detail)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.white.opacity(0.9))
            Spacer(minLength: 0)
        }
    }

    private func supportLinkRow(
        symbol: String,
        title: String,
        subtitle: String,
        url: URL
    ) -> some View {
        Link(destination: url) {
            HStack(spacing: 12) {
                ZStack {
                    Circle().fill(Color.green.opacity(0.16))
                    Circle().strokeBorder(Color.green.opacity(0.85), lineWidth: 1.4)
                    Image(systemName: symbol)
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(Color.green)
                }
                .frame(width: 42, height: 42)

                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.system(.subheadline, design: .rounded).weight(.heavy))
                        .foregroundStyle(.white)
                    Text(subtitle)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                Spacer(minLength: 4)

                Image(systemName: "arrow.up.right")
                    .font(.system(size: 13, weight: .heavy))
                    .foregroundStyle(AppTheme.accent)
            }
            .appCard(padding: 12)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("\(title) — \(subtitle)"))
    }

    private func supportInfo(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(label.uppercased())
                .font(.system(size: 11, weight: .heavy, design: .rounded))
                .kerning(0.8)
                .foregroundStyle(AppTheme.accent)
                .frame(width: 64, alignment: .leading)
            Text(value)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(.white.opacity(0.9))
            Spacer(minLength: 0)
        }
    }

    // MARK: - More tab

    @ViewBuilder
    private var moreContent: some View {
        Link(destination: AppLinks.whatsAppChannel) {
            HStack(spacing: 12) {
                ZStack {
                    Circle().fill(Color.green.opacity(0.16))
                    Circle().strokeBorder(Color.green.opacity(0.85), lineWidth: 1.5)
                    Image(systemName: "bubble.left.and.bubble.right.fill")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(Color.green)
                }
                .frame(width: 46, height: 46)

                VStack(alignment: .leading, spacing: 2) {
                    Text("WHATSAPP CHANNEL")
                        .font(.system(.subheadline, design: .rounded).weight(.black))
                        .foregroundStyle(.white)
                    Text("Join for updates, support & new patch drops")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                Spacer(minLength: 4)

                Text("JOIN")
                    .font(.system(size: 12, weight: .heavy, design: .rounded))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .frame(height: 30)
                    .background(AppTheme.pillGradient, in: Capsule())
            }
            .appCard(padding: 12)
        }
        .buttonStyle(.plain)

        HStack(spacing: 10) {
            actionCard(title: "IMPORT .3105", symbol: "square.and.arrow.down") { showImporter = true }
            actionCard(title: "NEW PATCH", symbol: "plus.square.fill") { showCreate = true }
            actionCard(title: "REFRESH", symbol: "arrow.clockwise") {
                Task { await remote.refresh() }
            }
        }

        HStack(spacing: 7) {
            Image(systemName: "bolt.fill")
                .font(.system(size: 14, weight: .bold))
                .foregroundStyle(AppTheme.accent)
            Text("LOCAL PATCHES")
                .font(.system(size: 15, weight: .heavy, design: .rounded))
                .kerning(1)
                .foregroundStyle(AppTheme.accent)
            Spacer()
            Text("\(localOnlyItems.count)")
                .font(.system(size: 12, weight: .heavy, design: .rounded))
                .foregroundStyle(.white)
                .padding(.horizontal, 9)
                .frame(height: 22)
                .background(AppTheme.pillGradient, in: Capsule())
        }
        .padding(.horizontal, 4)
        .padding(.top, 2)

        if localOnlyItems.isEmpty {
            Text("No local patches. Import a .3105 package or create a new one.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
                .appCard(padding: 16)
        } else {
            VStack(spacing: 10) {
                ForEach(localOnlyItems) { item in
                    PanelPatchRow(
                        patch: PanelPatch(
                            id: item.id.uuidString,
                            name: item.project?.name ?? "LOCKED PATCH",
                            subtitle: (item.project?.author.isEmpty == false
                                ? (item.project?.author ?? "SAFE")
                                : "SAFE").uppercased(),
                            remotePatch: nil,
                            localItem: item
                        )
                    )
                }
            }
        }
    }

    private func actionCard(title: String, symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 7) {
                Image(systemName: symbol)
                    .font(.system(size: 19, weight: .semibold))
                    .foregroundStyle(AppTheme.accent)
                Text(title)
                    .font(.system(size: 10, weight: .heavy, design: .rounded))
                    .kerning(0.5)
                    .foregroundStyle(.white)
                    .lineLimit(1)
                    .minimumScaleFactor(0.65)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 14)
            .appCard(padding: 0)
        }
        .buttonStyle(.plain)
    }

    // MARK: - Bottom tab bar

    private var tabBar: some View {
        HStack(spacing: 4) {
            ForEach(PanelTab.allCases) { tab in
                Button {
                    withAnimation(.easeInOut(duration: 0.16)) {
                        selectedTab = tab
                    }
                } label: {
                    VStack(spacing: 4) {
                        Image(systemName: tab.symbol)
                            .font(.system(size: 18, weight: .semibold))
                        Text(tab.title)
                            .font(.system(size: 9.5, weight: .bold, design: .rounded))
                            .kerning(0.3)
                            .lineLimit(1)
                            .minimumScaleFactor(0.65)
                    }
                    .foregroundStyle(selectedTab == tab ? AppTheme.accent : Color.white.opacity(0.62))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 9)
                    .background(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .fill(selectedTab == tab ? AppTheme.accent.opacity(0.16) : Color.clear)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(
                                selectedTab == tab ? AppTheme.accent.opacity(0.6) : Color.clear,
                                lineWidth: 1
                            )
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(tab.title))
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 7)
        .background(
            RoundedRectangle(cornerRadius: 26, style: .continuous)
                .fill(Color(red: 0.065, green: 0.035, blue: 0.04).opacity(0.97))
                .overlay(
                    RoundedRectangle(cornerRadius: 26, style: .continuous)
                        .strokeBorder(AppTheme.accent.opacity(0.35), lineWidth: 1)
                )
                .shadow(color: Color.black.opacity(0.7), radius: 16, x: 0, y: 6)
                .shadow(color: AppTheme.accent.opacity(0.22), radius: 12, x: 0, y: 0)
        )
        .padding(.horizontal, 12)
        .padding(.bottom, 2)
    }

    // MARK: - Sheets

    private var importerSheet: some View {
        FileDocumentPicker(
            allowedContentTypes: PatchPackagePickerPolicy.allowedContentTypes,
            copiesSelectedDocument: PatchPackagePickerPolicy.copiesSelectedDocument,
            allowsMultipleSelection: false,
            onSelection: { result in
                showImporter = false
                if case .success(let urls) = result, let url = urls.first {
                    store.importPackage(at: url)
                }
            },
            onCancel: { showImporter = false }
        )
        .ignoresSafeArea()
    }

    private var editorSheet: some View {
        PatchProjectEditorView(
            existingProject: nil,
            passwordIsProtected: false
        ) { project, password in
            store.create(project: project, password: password)
        }
    }

    private func consumeExternalImport() {
        guard let request = draftCoordinator.importRequest else { return }
        draftCoordinator.clearImport()
        store.importPackage(from: request.source)
    }
}

// MARK: - Unified patch row (online or local)

private struct PanelPatch: Identifiable {
    let id: String
    let name: String
    let subtitle: String
    let remotePatch: RemotePatch?
    let localItem: PatchLibraryItem?
}

private struct PanelPatchRow: View {
    @Environment(\.appLanguage) private var language
    @EnvironmentObject private var store: PatchProjectStore
    @ObservedObject private var remote = RemotePatchService.shared
    let patch: PanelPatch

    @State private var isOn = false
    @State private var isWorking = false
    @State private var statusText: String?
    @State private var actionAlert: PatchStoreAlert?
    @State private var restoreChangedPaths: [String] = []
    @State private var showChangedRestoreConfirmation = false

    private var currentLocalItem: PatchLibraryItem? {
        if let item = patch.localItem { return item }
        if let remotePatch = patch.remotePatch {
            return remote.installedItem(for: remotePatch, in: store.items)
        }
        return nil
    }

    private var currentProjectID: UUID? {
        if let item = currentLocalItem { return item.id }
        if let remotePatch = patch.remotePatch {
            return remote.localProjectID(for: remotePatch)
        }
        return nil
    }

    var body: some View {
        HStack(spacing: 10) {
            rowLabel
            Spacer(minLength: 6)
            actionButton
        }
        .appCard(padding: 12)
        .onAppear(perform: refreshState)
        .onReceive(NotificationCenter.default.publisher(for: .patchActivationDidChange)) { _ in
            refreshState()
        }
        .alert(item: $actionAlert) { alert in
            Alert(
                title: Text(language.text(alert.titleKey)),
                message: Text(alert.message(language: language)),
                dismissButton: .default(Text(language.text("common.ok")))
            )
        }
        .confirmationDialog(
            language.text("patch.restore_changed_title"),
            isPresented: $showChangedRestoreConfirmation,
            titleVisibility: .visible
        ) {
            Button(language.text("patch.restore_changed_action"), role: .destructive) {
                restorePatch(allowChangedTargets: true)
            }
            Button(language.text("common.cancel"), role: .cancel) {}
        } message: {
            Text(changedRestoreMessage)
        }
        .contextMenu {
            if let item = currentLocalItem {
                Button(role: .destructive) {
                    store.delete(item)
                } label: {
                    Label(language.text("common.delete"), systemImage: "trash")
                }
            }
        }
    }

    @ViewBuilder
    private var rowLabel: some View {
        if let item = currentLocalItem, !item.isLocked {
            NavigationLink {
                PatchProjectDetailView(store: store, projectID: item.id)
            } label: {
                rowText
            }
            .buttonStyle(.plain)
        } else {
            Button {
                if let item = currentLocalItem, item.isLocked {
                    store.requestUnlock(for: item)
                } else if patch.remotePatch != nil {
                    handleInject()
                }
            } label: {
                rowText
            }
            .buttonStyle(.plain)
        }
    }

    private var rowText: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(patch.name.uppercased())
                .font(.system(size: 16, weight: .heavy, design: .rounded))
                .foregroundStyle(.white)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            Text(statusText ?? patch.subtitle)
                .font(.system(size: 11, weight: .bold, design: .rounded))
                .kerning(0.8)
                .foregroundStyle(AppTheme.accent)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    private var toggleBinding: Binding<Bool> {
        Binding(
            get: { isOn },
            set: { newValue in
                guard !isWorking else { return }
                if newValue {
                    handleInject()
                } else {
                    restorePatch()
                }
            }
        )
    }

    private var actionButton: some View {
        HStack(spacing: 6) {
            Text(isOn ? "ON" : "OFF")
                .font(.system(size: 11, weight: .heavy, design: .rounded))
                .kerning(0.6)
                .foregroundStyle(isOn ? AppTheme.accent : Color.white.opacity(0.5))
                .frame(width: 26, alignment: .trailing)

            Toggle("", isOn: toggleBinding)
                .labelsHidden()
                .toggleStyle(SwitchToggleStyle(tint: AppTheme.accent))
                .disabled(isWorking)
                .accessibilityLabel(Text(isOn
                    ? "Patch is ON — turn off to restore original files"
                    : "Patch is OFF — turn on to apply"))

            if isWorking {
                ProgressView()
                    .controlSize(.small)
                    .tint(AppTheme.accent)
            }
        }
    }

    // MARK: Actions

    private func refreshState() {
        if let projectID = currentProjectID {
            isOn = DevicePatchService.latestReceipt(projectID: projectID) != nil
        } else {
            isOn = false
        }
    }

    private func handleInject() {
        guard !isWorking else { return }
        if let item = currentLocalItem {
            if item.isLocked {
                store.requestUnlock(for: item)
                refreshState()
                return
            }
            isOn = true
            applyLocal(item: item)
            return
        }
        guard let remotePatch = patch.remotePatch else {
            refreshState()
            return
        }
        isOn = true
        downloadAndApply(remotePatch)
    }

    private func applyLocal(item: PatchLibraryItem) {
        isWorking = true
        statusText = "APPLYING…"
        Task { @MainActor in
            do {
                try await Task.detached(priority: .userInitiated) {
                    try RemotePatchService.apply(item: item)
                }.value
                isWorking = false
                statusText = nil
                refreshState()
                store.reload()
                NotificationCenter.default.post(name: .patchActivationDidChange, object: nil)
            } catch let error as PatchPackageError {
                finishFailure(errorKey(for: error), errorArgument(for: error))
            } catch {
                finishFailure("patch.error.apply", nil)
            }
        }
    }

    private func downloadAndApply(_ remotePatch: RemotePatch) {
        isWorking = true
        statusText = "DOWNLOADING…"
        Task { @MainActor in
            do {
                let item = try await RemotePatchService.shared.ensureInstalled(remotePatch, store: store)
                statusText = "APPLYING…"
                try await Task.detached(priority: .userInitiated) {
                    try RemotePatchService.apply(item: item)
                }.value
                isWorking = false
                statusText = nil
                refreshState()
                store.reload()
                NotificationCenter.default.post(name: .patchActivationDidChange, object: nil)
            } catch let error as PatchPackageError {
                finishFailure(errorKey(for: error), errorArgument(for: error))
            } catch {
                finishFailure("patch.error.apply", nil)
            }
        }
    }

    private func restorePatch(allowChangedTargets: Bool = false) {
        guard let projectID = currentProjectID else {
            isOn = false
            return
        }
        guard let activeReceipt = DevicePatchService.latestReceipt(projectID: projectID) else {
            isOn = false
            return
        }
        isOn = false
        isWorking = true
        statusText = "RESTORING…"
        Task { @MainActor in
            do {
                let inspection = try await Task.detached(priority: .userInitiated) {
                    try DevicePatchService.inspectRestore(receipt: activeReceipt)
                }.value
                if !allowChangedTargets && !inspection.changedTargets.isEmpty {
                    isWorking = false
                    statusText = nil
                    refreshState()
                    restoreChangedPaths = inspection.changedTargets.map(\.displayPath)
                    showChangedRestoreConfirmation = true
                    return
                }
                try await Task.detached(priority: .userInitiated) {
                    try DevicePatchService.restore(
                        receipt: activeReceipt,
                        allowChangedTargets: allowChangedTargets
                    )
                }.value
                isWorking = false
                statusText = nil
                refreshState()
                store.reload()
                NotificationCenter.default.post(name: .patchActivationDidChange, object: nil)
            } catch let error as PatchPackageError {
                isWorking = false
                statusText = nil
                refreshState()
                actionAlert = PatchStoreAlert(
                    titleKey: "common.failed",
                    messageKey: errorKey(for: error),
                    messageArgument: errorArgument(for: error)
                )
            } catch {
                isWorking = false
                statusText = nil
                refreshState()
                actionAlert = PatchStoreAlert(
                    titleKey: "common.failed",
                    messageKey: "patch.error.restore"
                )
            }
        }
    }

    private func finishFailure(_ messageKey: String, _ argument: String?) {
        isWorking = false
        statusText = nil
        refreshState()
        actionAlert = PatchStoreAlert(
            titleKey: "common.failed",
            messageKey: messageKey,
            messageArgument: argument
        )
    }

    private var changedRestoreMessage: String {
        var visiblePaths = restoreChangedPaths.prefix(5).joined(separator: "\n")
        if restoreChangedPaths.count > 5 {
            visiblePaths += "\n…"
        }
        return language.text(
            "patch.restore_changed_message",
            Int64(restoreChangedPaths.count),
            visiblePaths
        )
    }

    private func errorKey(for error: PatchPackageError) -> String {
        guard let item = currentLocalItem,
              item.project?.isPrivate == true,
              !item.isAuthorCopy else {
            return error.localizationKey
        }
        return "patch.error.private_operation"
    }

    private func errorArgument(for error: PatchPackageError) -> String? {
        guard let item = currentLocalItem,
              item.project?.isPrivate == true,
              !item.isAuthorCopy else {
            return error.localizationArgument
        }
        return nil
    }
}

// MARK: - Unlock

struct PatchUnlockView: View {
    @Environment(\.appLanguage) private var language
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var store: PatchProjectStore
    let request: PatchPasswordRequest
    @State private var password = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    SecureField(language.text("patch.password"), text: $password)
                        .textContentType(.password)
                        .submitLabel(.done)
                        .onSubmit(unlock)
                        .onChange(of: password) { _ in
                            store.clearUnlockError()
                        }
                    if let errorKey = store.unlockErrorKey {
                        Text(language.text(errorKey))
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                } footer: {
                    if let origin = request.origin {
                        Text(language.text(
                            "patch.password_repo_contact",
                            origin.repositoryName
                        ))
                    } else {
                        Text(language.text("patch.password_once_message"))
                    }
                }
            }
            .navigationTitle(language.text("patch.unlock"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(language.text("common.cancel")) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(language.text("patch.unlock"), action: unlock)
                        .disabled(password.isEmpty || store.isBusy)
                }
            }
        }
    }

    private func unlock() {
        guard !password.isEmpty else { return }
        store.unlock(password: password)
    }
}

private struct PatchStorePresentationModifier: ViewModifier {
    @Environment(\.appLanguage) private var language
    @ObservedObject var store: PatchProjectStore

    func body(content: Content) -> some View {
        content
            .sheet(item: $store.passwordRequest, onDismiss: store.cancelUnlock) { request in
                PatchUnlockView(store: store, request: request)
            }
            .alert(item: $store.alert) { alert in
                Alert(
                    title: Text(language.text(alert.titleKey)),
                    message: Text(alert.message(language: language)),
                    dismissButton: .default(Text(language.text("common.ok")))
                )
            }
    }
}

extension View {
    func patchStorePresentation(_ store: PatchProjectStore) -> some View {
        modifier(PatchStorePresentationModifier(store: store))
    }
}

// MARK: - Detail

private struct PatchProjectDetailView: View {
    @Environment(\.appLanguage) private var language
    @ObservedObject var store: PatchProjectStore
    let projectID: UUID
    @State private var showEditor = false
    @State private var editingRule: PatchRule?
    @State private var showChangedRestoreConfirmation = false
    @State private var restoreChangedPaths: [String] = []
    @State private var isWorking = false
    @State private var actionAlert: PatchStoreAlert?
    @State private var shareRequest: PatchShareRequest?
    @State private var receipt: PatchTransactionReceipt?

    private var item: PatchLibraryItem? {
        store.items.first(where: { $0.id == projectID })
    }

    private var isApplied: Bool {
        receipt != nil
    }

    private var isWorkspaceProject: Bool {
        (item?.summary.schemaVersion ?? 1) >= 2
    }

    private var toggleBinding: Binding<Bool> {
        Binding(
            get: { isApplied },
            set: { newValue in
                guard !isWorking else { return }
                if newValue {
                    apply()
                } else {
                    prepareRestore()
                }
            }
        )
    }

    var body: some View {
        ZStack {
            AppBackground()

            List {
                if let item, let project = item.project {
                    Section {
                        HStack(spacing: 14) {
                            ZStack {
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .fill(isApplied
                                        ? AnyShapeStyle(AppTheme.brandGradient)
                                        : AnyShapeStyle(AppTheme.accentSoft))
                                    .frame(width: 44, height: 44)
                                Image(systemName: isApplied ? "checkmark.shield.fill" : "shield")
                                    .font(.system(size: 19, weight: .semibold))
                                    .foregroundStyle(isApplied ? Color.white : AppTheme.accent)
                            }
                            VStack(alignment: .leading, spacing: 3) {
                                Text(language.text(isApplied
                                    ? "patch.toggle.on_title"
                                    : "patch.toggle.off_title"))
                                    .font(.system(.body, design: .rounded).weight(.semibold))
                                Text(language.text(isWorking
                                    ? "patch.toggle.working_detail"
                                    : (isApplied
                                        ? "patch.toggle.on_detail"
                                        : "patch.toggle.off_detail")))
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            Spacer(minLength: 8)
                            if isWorking {
                                ProgressView()
                                    .controlSize(.small)
                            }
                            Toggle("", isOn: toggleBinding)
                                .labelsHidden()
                                .toggleStyle(SwitchToggleStyle(tint: AppTheme.accent))
                                .disabled(isWorking)
                                .accessibilityLabel(language.text("patch.toggle.on_title"))
                        }
                        .padding(.vertical, 4)
                    } footer: {
                        Text(language.text("patch.toggle.footer"))
                    }

                    Section(language.text("patch.information")) {
                        if !project.author.isEmpty {
                            patchInfoRow(
                                label: language.text("patch.author"),
                                value: project.author
                            )
                        }
                        patchInfoRow(label: language.text("patch.privacy")) {
                            Label(
                                language.text(project.isPrivate
                                    ? "patch.private"
                                    : "patch.public"),
                                systemImage: project.isPrivate
                                    ? "eye.slash.fill"
                                    : "eye"
                            )
                            .foregroundStyle(project.isPrivate ? AppTheme.accent : Color.secondary)
                        }
                        if let origin = item.origin {
                            patchInfoRow(
                                label: language.text("repository.source"),
                                value: origin.repositoryName
                            )
                        }
                    }

                    if project.isPrivate && !item.canInspectContents {
                        Section {
                            VStack(spacing: 10) {
                                ZStack {
                                    Circle()
                                        .fill(AppTheme.accentSoft)
                                        .frame(width: 72, height: 72)
                                    Image(systemName: "lock.shield.fill")
                                        .font(.system(size: 28, weight: .semibold))
                                        .foregroundStyle(AppTheme.accent)
                                }
                                Text(language.text("patch.private_hidden_title"))
                                    .font(.headline)
                                Text(language.text("patch.private_hidden_message"))
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                                    .multilineTextAlignment(.center)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 16)
                        }
                    } else if isWorkspaceProject {
                        Section {
                            ForEach(project.allBundleIdentifiers, id: \.self) { bundleID in
                                Label {
                                    Text(bundleID)
                                        .font(.subheadline.monospaced())
                                } icon: {
                                    Image(systemName: "app.dashed")
                                        .foregroundStyle(AppTheme.accent)
                                }
                            }
                            LabeledContent(language.text("patch.files")) {
                                Text("\(project.rules.count)")
                            }
                            LabeledContent(language.text("patch.folders")) {
                                Text("\(project.directories.count)")
                            }
                            if let workspaceURL = item.workspaceURL {
                                NavigationLink {
                                    FileBrowserView(
                                        containerPath: workspaceURL.path,
                                        title: project.name,
                                        bundleID: nil
                                    )
                                } label: {
                                    Label(
                                        language.text("patch.open_workspace"),
                                        systemImage: "folder"
                                    )
                                }
                            }
                        } header: {
                            Text(language.text("patch.workspace"))
                        } footer: {
                            Text(language.text("patch.workspace_detail_footer"))
                        }
                    } else {
                        Section {
                            ForEach(project.rules) { rule in
                                Button {
                                    editingRule = rule
                                } label: {
                                    HStack(spacing: 10) {
                                        ruleSummary(rule)
                                        Spacer(minLength: 8)
                                        Image(systemName: "chevron.right")
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(.tertiary)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityHint(language.text("patch.edit_rule_hint"))
                            }
                        } header: {
                            Text(language.text("patch.rules"))
                        } footer: {
                            Text(language.text("patch.legacy_footer"))
                        }
                    }

                    Section(language.text("patch.password")) {
                        HStack(spacing: 12) {
                            Image(systemName: item.summary.isPasswordProtected ? "lock.fill" : "lock.open")
                                .foregroundStyle(AppTheme.accent)
                                .frame(width: 24)
                            Text(language.text(item.summary.isPasswordProtected
                                ? "patch.password_locked"
                                : "patch.no_password"))
                                .font(.subheadline)
                        }
                    }

                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
        }
        .navigationTitle(item?.project?.name ?? language.text("patch.title"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(.hidden, for: .navigationBar)
        .onAppear {
            receipt = DevicePatchService.latestReceipt(projectID: projectID)
        }
        .onReceive(NotificationCenter.default.publisher(for: .patchActivationDidChange)) { _ in
            receipt = DevicePatchService.latestReceipt(projectID: projectID)
        }
        .toolbar {
            ToolbarItem(placement: .navigationBarTrailing) {
                if isWorking {
                    ProgressView()
                } else {
                    HStack(spacing: 14) {
                        Button(action: prepareExport) {
                            Image(systemName: "square.and.arrow.up")
                        }
                        .disabled(item?.project == nil)
                        .accessibilityLabel(language.text("patch.export"))

                        if !isWorkspaceProject, item?.canInspectContents == true {
                            Button(language.text("patch.edit")) { showEditor = true }
                                .disabled(item?.project == nil)
                        }
                    }
                }
            }
        }
        .sheet(isPresented: $showEditor) {
            if let item, let project = item.project {
                PatchProjectEditorView(
                    existingProject: project,
                    passwordIsProtected: item.summary.isPasswordProtected
                ) { updatedProject, _ in
                    store.update(project: updatedProject)
                }
            }
        }
        .sheet(item: $editingRule) { rule in
            PatchRuleEditorView(rule: rule) { updatedRule in
                updateRule(updatedRule)
            }
        }
        .confirmationDialog(
            language.text("patch.restore_changed_title"),
            isPresented: $showChangedRestoreConfirmation,
            titleVisibility: .visible
        ) {
            Button(language.text("patch.restore_changed_action"), role: .destructive) {
                restore(allowChangedTargets: true)
            }
            Button(language.text("common.cancel"), role: .cancel) {}
        } message: {
            Text(changedRestoreMessage)
        }
        .alert(item: $actionAlert) { alert in
            Alert(
                title: Text(language.text(alert.titleKey)),
                message: Text(alert.message(language: language)),
                dismissButton: .default(Text(language.text("common.ok")))
            )
        }
        .sheet(item: $shareRequest) { request in
            PatchActivityView(items: [request.url])
                .ignoresSafeArea()
        }
    }

    private func patchInfoRow(
        label: String,
        value: String
    ) -> some View {
        patchInfoRow(label: label) {
            Text(value)
                .foregroundStyle(.primary)
        }
    }

    private func patchInfoRow<Content: View>(
        label: String,
        @ViewBuilder value: () -> Content
    ) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label)
                .foregroundStyle(.secondary)
            Spacer(minLength: 16)
            value()
                .multilineTextAlignment(.trailing)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(.subheadline)
        .padding(.vertical, 5)
    }

    private func ruleSummary(_ rule: PatchRule) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(rule.bundleID)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.primary)
            Text(rule.relativePath)
                .font(.caption.monospaced())
                .foregroundStyle(.secondary)
                .lineLimit(2)
            Label(rule.replacementFilename, systemImage: "arrow.triangle.2.circlepath")
                .font(.caption)
                .foregroundStyle(AppTheme.accent)
        }
        .padding(.vertical, 3)
    }

    private func updateRule(_ updatedRule: PatchRule) {
        guard var project = item?.project,
              let index = project.rules.firstIndex(where: { $0.id == updatedRule.id }) else {
            return
        }
        project.rules[index] = updatedRule
        project.updatedAt = Date()
        do {
            try PatchPackageCodec.validate(project)
            store.update(project: project)
        } catch let error as PatchPackageError {
            actionAlert = PatchStoreAlert(
                titleKey: "common.failed",
                messageKey: error.localizationKey,
                messageArgument: error.localizationArgument
            )
        } catch {
            actionAlert = PatchStoreAlert(
                titleKey: "common.failed",
                messageKey: "patch.error.invalid_project"
            )
        }
    }

    private func apply() {
        guard let item, let baseProject = item.project else { return }
        isWorking = true
        Task.detached(priority: .userInitiated) {
            do {
                let project = item.summary.schemaVersion >= 2 && item.canInspectContents
                    ? try PatchProjectLibrary.synchronizeWorkspace(item: item)
                    : baseProject
                _ = try DevicePatchService.apply(project: project)
                await MainActor.run {
                    store.reload()
                    receipt = DevicePatchService.latestReceipt(projectID: projectID)
                    isWorking = false
                    NotificationCenter.default.post(name: .patchActivationDidChange, object: nil)
                    actionAlert = PatchStoreAlert(titleKey: "common.done", messageKey: "patch.applied_message")
                }
            } catch let error as PatchPackageError {
                await MainActor.run {
                    isWorking = false
                    actionAlert = PatchStoreAlert(
                        titleKey: "common.failed",
                        messageKey: privateErrorKey(for: error),
                        messageArgument: privateErrorArgument(for: error)
                    )
                }
            } catch {
                await MainActor.run {
                    isWorking = false
                    actionAlert = PatchStoreAlert(titleKey: "common.failed", messageKey: "patch.error.apply")
                }
            }
        }
    }

    private func prepareExport() {
        guard let item else { return }
        isWorking = true
        Task.detached(priority: .userInitiated) {
            do {
                if item.summary.schemaVersion >= 2, item.canInspectContents {
                    _ = try PatchProjectLibrary.synchronizeWorkspace(item: item)
                }
                await MainActor.run {
                    store.reload()
                    isWorking = false
                    shareRequest = PatchShareRequest(url: item.packageURL)
                }
            } catch let error as PatchPackageError {
                await MainActor.run {
                    isWorking = false
                    actionAlert = PatchStoreAlert(
                        titleKey: "common.failed",
                        messageKey: privateErrorKey(for: error),
                        messageArgument: privateErrorArgument(for: error)
                    )
                }
            } catch {
                await MainActor.run {
                    isWorking = false
                    actionAlert = PatchStoreAlert(
                        titleKey: "common.failed",
                        messageKey: "patch.error.invalid_project"
                    )
                }
            }
        }
    }

    private var changedRestoreMessage: String {
        guard item?.project?.isPrivate != true || item?.isAuthorCopy == true else {
            return language.text(
                "patch.restore_changed_private_message",
                Int64(restoreChangedPaths.count)
            )
        }
        var visiblePaths = restoreChangedPaths.prefix(5).joined(separator: "\n")
        if restoreChangedPaths.count > 5 {
            visiblePaths += "\n…"
        }
        return language.text(
            "patch.restore_changed_message",
            Int64(restoreChangedPaths.count),
            visiblePaths
        )
    }

    private func prepareRestore() {
        guard let activeReceipt = receipt else { return }
        isWorking = true
        Task.detached(priority: .userInitiated) {
            do {
                let inspection = try DevicePatchService.inspectRestore(receipt: activeReceipt)
                if inspection.changedTargets.isEmpty {
                    try DevicePatchService.restore(receipt: activeReceipt)
                    await MainActor.run {
                        receipt = DevicePatchService.latestReceipt(projectID: projectID)
                        isWorking = false
                        NotificationCenter.default.post(name: .patchActivationDidChange, object: nil)
                        actionAlert = PatchStoreAlert(
                            titleKey: "common.done",
                            messageKey: "patch.restored_message"
                        )
                    }
                } else {
                    await MainActor.run {
                        isWorking = false
                        restoreChangedPaths = inspection.changedTargets.map(\.displayPath)
                        showChangedRestoreConfirmation = true
                    }
                }
            } catch let error as PatchPackageError {
                await MainActor.run {
                    isWorking = false
                    actionAlert = PatchStoreAlert(
                        titleKey: "common.failed",
                        messageKey: privateErrorKey(for: error),
                        messageArgument: privateErrorArgument(for: error)
                    )
                }
            } catch {
                await MainActor.run {
                    isWorking = false
                    actionAlert = PatchStoreAlert(
                        titleKey: "common.failed",
                        messageKey: "patch.error.restore"
                    )
                }
            }
        }
    }

    private func restore(allowChangedTargets: Bool) {
        guard let activeReceipt = receipt else { return }
        isWorking = true
        Task.detached(priority: .userInitiated) {
            do {
                try DevicePatchService.restore(
                    receipt: activeReceipt,
                    allowChangedTargets: allowChangedTargets
                )
                await MainActor.run {
                    receipt = DevicePatchService.latestReceipt(projectID: projectID)
                    isWorking = false
                    NotificationCenter.default.post(name: .patchActivationDidChange, object: nil)
                    actionAlert = PatchStoreAlert(titleKey: "common.done", messageKey: "patch.restored_message")
                }
            } catch let error as PatchPackageError {
                await MainActor.run {
                    isWorking = false
                    actionAlert = PatchStoreAlert(
                        titleKey: "common.failed",
                        messageKey: privateErrorKey(for: error),
                        messageArgument: privateErrorArgument(for: error)
                    )
                }
            } catch {
                await MainActor.run {
                    isWorking = false
                    actionAlert = PatchStoreAlert(titleKey: "common.failed", messageKey: "patch.error.restore")
                }
            }
        }
    }

    private func privateErrorKey(for error: PatchPackageError) -> String {
        guard item?.project?.isPrivate == true,
              item?.isAuthorCopy == false else {
            return error.localizationKey
        }
        return "patch.error.private_operation"
    }

    private func privateErrorArgument(for error: PatchPackageError) -> String? {
        guard item?.project?.isPrivate == true,
              item?.isAuthorCopy == false else {
            return error.localizationArgument
        }
        return nil
    }
}

private struct PatchShareRequest: Identifiable {
    let id = UUID()
    let url: URL
}

private struct PatchActivityView: UIViewControllerRepresentable {
    let items: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }

    func updateUIViewController(
        _ uiViewController: UIActivityViewController,
        context: Context
    ) {}
}
