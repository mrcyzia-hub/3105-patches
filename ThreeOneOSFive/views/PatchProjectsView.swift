import SwiftUI
import UIKit
import UniformTypeIdentifiers

private enum PatchPackagePickerPolicy {
    static let packageType = UTType(filenameExtension: "3105") ?? .data
    static let allowedContentTypes: [UTType] = [packageType, .data]
    static let copiesSelectedDocument = true
}


extension Notification.Name {
    /// Posted whenever a patch is applied or restored so every toggle stays in sync.
    static let patchActivationDidChange = Notification.Name("mrcy.patchActivationDidChange")
}

enum AppLinks {
    /// Official MRCY WhatsApp channel.
    static let whatsAppChannel = URL(string: "https://chat.whatsapp.com/IsV6DwhPkeJH40vC17XJV2?s=cl&p=i&iam=2")!
}

/// The only screen of the app: MRCY External branded patch library.
struct PatchProjectsView: View {
    @Environment(\.appLanguage) private var language
    @EnvironmentObject private var draftCoordinator: PatchDraftCoordinator
    @EnvironmentObject private var store: PatchProjectStore
    @State private var showCreate = false
    @State private var showImporter = false
    @State private var searchText = ""

    init() {
#if targetEnvironment(simulator)
        _showCreate = State(
            initialValue: ProcessInfo.processInfo.arguments.contains("--simulate-patch-editor")
        )
#endif
    }

    private var filteredItems: [PatchLibraryItem] {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return store.items }
        return store.items.filter { item in
            if item.packageURL.lastPathComponent.localizedCaseInsensitiveContains(query) {
                return true
            }
            guard let project = item.project else { return false }
            if project.name.localizedCaseInsensitiveContains(query)
                || project.author.localizedCaseInsensitiveContains(query) {
                return true
            }
            guard item.canInspectContents else { return false }
            return project.allBundleIdentifiers.contains {
                    $0.localizedCaseInsensitiveContains(query)
                }
                || project.directories.contains {
                    $0.relativePath.localizedCaseInsensitiveContains(query)
                }
                || project.rules.contains {
                    $0.relativePath.localizedCaseInsensitiveContains(query)
                        || $0.replacementFilename.localizedCaseInsensitiveContains(query)
                }
        }
    }

    var body: some View {
        NavigationStack {
            ZStack {
                AppBackground()

                ScrollView {
                    VStack(spacing: 14) {
                        MRCYWordmark()
                            .padding(.top, 6)

                        statusCard
                            .padding(.horizontal, 16)

                        AppSearchField(
                            text: $searchText,
                            prompt: language.text("installed.search"),
                            clearLabel: language.text("common.clear")
                        )

                        if store.items.isEmpty && store.isBusy {
                            loadingState
                        } else if store.items.isEmpty {
                            emptyState
                                .padding(.horizontal, 16)
                        } else if filteredItems.isEmpty {
                            searchEmptyState
                                .padding(.horizontal, 16)
                        } else {
                            sectionHeader
                                .padding(.horizontal, 16)

                            LazyVStack(spacing: 10) {
                                ForEach(filteredItems) { item in
                                    PatchCardRow(item: item, store: store)
                                }
                            }
                            .padding(.horizontal, 16)
                        }

                        brandBanner
                            .padding(.horizontal, 16)
                            .padding(.top, 4)
                    }
                    .padding(.bottom, 28)
                }
                .scrollDismissesKeyboard(.interactively)
            }
            .navigationTitle("")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.hidden, for: .navigationBar)
            .toolbar {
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
                    } label: {
                        if store.isBusy {
                            ProgressView()
                        } else {
                            Image(systemName: "plus.circle.fill")
                                .font(.title3)
                                .foregroundStyle(AppTheme.brandGradient)
                        }
                    }
                    .disabled(store.isBusy)
                    .accessibilityLabel(language.text("patch.add"))
                }
            }
            .sheet(isPresented: $showImporter) {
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
                    onCancel: {
                        showImporter = false
                    }
                )
                .ignoresSafeArea()
            }
            .sheet(isPresented: $showCreate) {
                PatchProjectEditorView(
                    existingProject: nil,
                    passwordIsProtected: false
                ) { project, password in
                    store.create(project: project, password: password)
                }
            }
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
            .onAppear {
                consumeExternalImport()
            }
            .onChange(of: draftCoordinator.importRequest?.id) { _ in
                consumeExternalImport()
            }
        }
    }

    // MARK: - Brand header

    private var statusCard: some View {
        HStack(spacing: 14) {
            AppLogo(size: 66)

            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 5) {
                    Image(systemName: "checkmark.seal.fill")
                        .foregroundStyle(AppTheme.accent)
                    Text("MRCY")
                        .foregroundStyle(.white)
                    Text("External")
                        .foregroundStyle(AppTheme.accent)
                }
                .font(.system(size: 20, weight: .black, design: .rounded))

                HStack(spacing: 6) {
                    Circle()
                        .fill(Color.green)
                        .frame(width: 8, height: 8)
                        .shadow(color: Color.green.opacity(0.9), radius: 4)
                    Text("Online • Premium Panel")
                        .font(.system(size: 13, weight: .medium, design: .rounded))
                        .foregroundStyle(.secondary)
                }

                HStack(spacing: 5) {
                    Image(systemName: "checkmark.shield.fill")
                    Text("100% Safe  |  All Time")
                }
                .font(.system(size: 11, weight: .bold, design: .rounded))
                .foregroundStyle(.white.opacity(0.92))
                .padding(.horizontal, 10)
                .frame(height: 24)
                .background(AppTheme.accent.opacity(0.32), in: Capsule())
                .overlay(Capsule().strokeBorder(AppTheme.accent.opacity(0.55), lineWidth: 0.8))
            }

            Spacer(minLength: 0)
        }
        .appCard(padding: 14)
    }

    private var sectionHeader: some View {
        HStack(spacing: 12) {
            AppRowIcon(systemName: "shippingbox.fill", symbolSize: 17, frameSize: 40)
            VStack(alignment: .leading, spacing: 2) {
                Text(language.text("patch.library_title"))
                    .font(.system(.headline, design: .rounded).weight(.bold))
                    .foregroundStyle(.primary)
                Text(language.text("patch.library_subtitle", Int64(store.items.count)))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: 8)
            HStack(spacing: 4) {
                Image(systemName: "crown.fill")
                Text("\(store.items.count)")
            }
            .font(.caption.weight(.bold))
            .foregroundStyle(.white)
            .padding(.horizontal, 10)
            .frame(height: 26)
            .background(AppTheme.brandGradient, in: Capsule())
            .shadow(color: AppTheme.accent.opacity(0.6), radius: 6, x: 0, y: 2)
        }
        .appCard(padding: 12)
    }

    private var brandBanner: some View {
        Link(destination: AppLinks.whatsAppChannel) {
            HStack(spacing: 12) {
                ZStack {
                    Circle()
                        .fill(Color.green.opacity(0.16))
                    Circle()
                        .strokeBorder(Color.green.opacity(0.85), lineWidth: 1.5)
                    Image(systemName: "bubble.left.and.bubble.right.fill")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(Color.green)
                }
                .frame(width: 44, height: 44)
                .shadow(color: Color.green.opacity(0.5), radius: 8)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 4) {
                        Text("MRCY")
                            .foregroundStyle(.white)
                        Text("Panel Store")
                            .foregroundStyle(AppTheme.accent)
                    }
                    .font(.system(.subheadline, design: .rounded).weight(.black))
                    Text("Join our WhatsApp channel • Trusted Panel")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                Spacer(minLength: 6)

                HStack(spacing: 4) {
                    Image(systemName: "arrow.up.right")
                    Text("Join")
                }
                .font(.system(.caption, design: .rounded).weight(.bold))
                .foregroundStyle(.white)
                .padding(.horizontal, 12)
                .frame(height: 30)
                .background(AppTheme.brandGradient, in: Capsule())
                .shadow(color: AppTheme.accent.opacity(0.6), radius: 6, x: 0, y: 2)
            }
            .appCard(padding: 12)
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text("MRCY Panel Store — Join our WhatsApp channel"))
    }

    // MARK: - States

    private var emptyState: some View {
        VStack(spacing: 14) {
            AppRowIcon(systemName: "shippingbox.fill", symbolSize: 32, frameSize: 88)

            Text(language.text("installed.empty_title"))
                .font(.system(.title3, design: .rounded).weight(.bold))

            Text(language.text("installed.empty_message"))
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)

            VStack(spacing: 10) {
                Button {
                    showCreate = true
                } label: {
                    Label(language.text("patch.new"), systemImage: "plus")
                        .font(.system(.subheadline, design: .rounded).weight(.bold))
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)

                Button {
                    showImporter = true
                } label: {
                    Label(language.text("patch.import"), systemImage: "square.and.arrow.down")
                        .font(.system(.subheadline, design: .rounded).weight(.bold))
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .controlSize(.large)
            }
            .padding(.top, 6)
        }
        .frame(maxWidth: .infinity)
        .appCard(padding: 24)
    }

    private var loadingState: some View {
        VStack(spacing: 12) {
            ProgressView()
            Text(language.text("installed.loading"))
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .padding(.vertical, 64)
    }

    private var searchEmptyState: some View {
        VStack(spacing: 10) {
            AppRowIcon(systemName: "magnifyingglass", symbolSize: 28, frameSize: 72)
            Text(language.text("patch.search_empty"))
                .font(.system(.headline, design: .rounded).weight(.bold))
            Text(language.text("patch.search_empty_message"))
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
        }
        .frame(maxWidth: .infinity)
        .appCard(padding: 24)
    }

    private func consumeExternalImport() {
        guard let request = draftCoordinator.importRequest else { return }
        draftCoordinator.clearImport()
        store.importPackage(from: request.source)
    }
}

// MARK: - Patch card row (one ON/OFF switch per patch)

private struct PatchCardRow: View {
    @Environment(\.appLanguage) private var language
    let item: PatchLibraryItem
    @ObservedObject var store: PatchProjectStore
    @State private var isOn = false
    @State private var isWorking = false
    @State private var actionAlert: PatchStoreAlert?
    @State private var restoreChangedPaths: [String] = []
    @State private var showChangedRestoreConfirmation = false

    private var toggleBinding: Binding<Bool> {
        Binding(
            get: { isOn },
            set: { newValue in
                guard !isWorking else { return }
                if item.isLocked {
                    store.requestUnlock(for: item)
                    return
                }
                if newValue {
                    applyPatch()
                } else {
                    restorePatch()
                }
            }
        )
    }

    var body: some View {
        HStack(spacing: 10) {
            linkLabel

            if isWorking {
                ProgressView()
                    .controlSize(.small)
            }

            Toggle("", isOn: toggleBinding)
                .labelsHidden()
                .toggleStyle(SwitchToggleStyle(tint: AppTheme.accent))
                .disabled(isWorking)
                .accessibilityLabel(Text(item.project?.name ?? language.text("patch.locked_project")))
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
            Button(role: .destructive) {
                store.delete(item)
            } label: {
                Label(language.text("common.delete"), systemImage: "trash")
            }
        }
    }

    @ViewBuilder
    private var linkLabel: some View {
        if item.isLocked {
            Button {
                store.requestUnlock(for: item)
            } label: {
                rowContent
            }
            .buttonStyle(.plain)
        } else {
            NavigationLink {
                PatchProjectDetailView(store: store, projectID: item.id)
            } label: {
                rowContent
            }
            .buttonStyle(.plain)
        }
    }

    private var rowContent: some View {
        HStack(spacing: 12) {
            AppRowIcon(
                systemName: item.isLocked ? "lock.fill" : "shippingbox.fill",
                tint: isOn ? AppTheme.accentSecondary : AppTheme.accent,
                symbolSize: 19,
                frameSize: 48
            )

            VStack(alignment: .leading, spacing: 3) {
                Text(item.project?.name ?? language.text("patch.locked_project"))
                    .font(.system(.body, design: .rounded).weight(.bold))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                HStack(spacing: 6) {
                    Text(language.text("installed.kind.patch"))
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(AppTheme.accent)
                        .padding(.horizontal, 7)
                        .frame(height: 20)
                        .background(AppTheme.accentSoft, in: Capsule())
                    if item.summary.isPasswordProtected {
                        Image(systemName: "key.fill")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .accessibilityLabel(language.text("patch.password_protected"))
                    }
                    if item.project?.isPrivate == true {
                        Image(systemName: "eye.slash.fill")
                            .font(.caption2)
                            .foregroundStyle(AppTheme.accent)
                            .accessibilityLabel(language.text("patch.private"))
                    }
                }
            }

            Spacer(minLength: 4)

            Image(systemName: "chevron.right.2")
                .font(.caption.weight(.bold))
                .foregroundStyle(AppTheme.accent.opacity(0.9))
                .accessibilityHidden(true)
        }
        .contentShape(Rectangle())
    }

    private var subtitle: String {
        if item.isLocked {
            return language.text("patch.tap_to_unlock")
        }
        if let author = item.project?.author, !author.isEmpty {
            return language.text("patch.by_author", author)
        }
        return rowDetail
    }

    private var rowDetail: String {
        if item.project?.isPrivate == true, !item.isAuthorCopy {
            return language.text("patch.private_received")
        }
        return language.text(
            item.summary.schemaVersion >= 2
                ? "patch.workspace_items_count"
                : "patch.rules_count",
            Int64((item.project?.rules.count ?? 0) + (item.project?.directories.count ?? 0))
        )
    }

    private var changedRestoreMessage: String {
        guard item.project?.isPrivate != true || item.isAuthorCopy else {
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

    private func refreshState() {
        isOn = DevicePatchService.latestReceipt(projectID: item.id) != nil
    }

    private func applyPatch() {
        guard let baseProject = item.project else { return }
        isWorking = true
        Task.detached(priority: .userInitiated) {
            do {
                let project = item.summary.schemaVersion >= 2 && item.canInspectContents
                    ? try PatchProjectLibrary.synchronizeWorkspace(item: item)
                    : baseProject
                _ = try DevicePatchService.apply(project: project)
                await MainActor.run {
                    isWorking = false
                    isOn = DevicePatchService.latestReceipt(projectID: item.id) != nil
                    store.reload()
                    NotificationCenter.default.post(name: .patchActivationDidChange, object: nil)
                }
            } catch let error as PatchPackageError {
                await MainActor.run {
                    isWorking = false
                    isOn = false
                    actionAlert = PatchStoreAlert(
                        titleKey: "common.failed",
                        messageKey: errorKey(for: error),
                        messageArgument: errorArgument(for: error)
                    )
                }
            } catch {
                await MainActor.run {
                    isWorking = false
                    isOn = false
                    actionAlert = PatchStoreAlert(
                        titleKey: "common.failed",
                        messageKey: "patch.error.apply"
                    )
                }
            }
        }
    }

    private func restorePatch(allowChangedTargets: Bool = false) {
        guard let activeReceipt = DevicePatchService.latestReceipt(projectID: item.id) else {
            isOn = false
            return
        }
        isWorking = true
        Task.detached(priority: .userInitiated) {
            do {
                if !allowChangedTargets {
                    let inspection = try DevicePatchService.inspectRestore(receipt: activeReceipt)
                    if !inspection.changedTargets.isEmpty {
                        await MainActor.run {
                            isWorking = false
                            restoreChangedPaths = inspection.changedTargets.map(\.displayPath)
                            showChangedRestoreConfirmation = true
                        }
                        return
                    }
                }
                try DevicePatchService.restore(
                    receipt: activeReceipt,
                    allowChangedTargets: allowChangedTargets
                )
                await MainActor.run {
                    isWorking = false
                    isOn = DevicePatchService.latestReceipt(projectID: item.id) != nil
                    store.reload()
                    NotificationCenter.default.post(name: .patchActivationDidChange, object: nil)
                }
            } catch let error as PatchPackageError {
                await MainActor.run {
                    isWorking = false
                    isOn = DevicePatchService.latestReceipt(projectID: item.id) != nil
                    actionAlert = PatchStoreAlert(
                        titleKey: "common.failed",
                        messageKey: errorKey(for: error),
                        messageArgument: errorArgument(for: error)
                    )
                }
            } catch {
                await MainActor.run {
                    isWorking = false
                    isOn = DevicePatchService.latestReceipt(projectID: item.id) != nil
                    actionAlert = PatchStoreAlert(
                        titleKey: "common.failed",
                        messageKey: "patch.error.restore"
                    )
                }
            }
        }
    }

    private func errorKey(for error: PatchPackageError) -> String {
        guard item.project?.isPrivate == true, !item.isAuthorCopy else {
            return error.localizationKey
        }
        return "patch.error.private_operation"
    }

    private func errorArgument(for error: PatchPackageError) -> String? {
        guard item.project?.isPrivate == true, !item.isAuthorCopy else {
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
