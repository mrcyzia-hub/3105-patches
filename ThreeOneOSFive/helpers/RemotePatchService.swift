import Foundation
import Combine

/// A patch published from the Admin Dashboard into `patches/index.json`.
struct RemotePatch: Codable, Identifiable, Equatable {
    let id: String
    let name: String
    let subtitle: String?
    let category: String
    /// "normal" (Free Fire Normal) or "max" (Free Fire MAX).
    let game: String?
    let section: String?
    let fileName: String
    let updatedAt: String?

    /// Effective game bucket. Uses the explicit `game` field when present and
    /// falls back to the legacy `section` value ("FF NORMAL" / "FF MAX").
    var gameKey: String {
        let raw = (game ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !raw.isEmpty {
            return (raw.contains("max") || raw.contains("pubg")) ? "max" : "normal"
        }
        let legacy = (section ?? "").lowercased()
        return (legacy.contains("max") || legacy.contains("pubg")) ? "max" : "normal"
    }

    var displaySection: String {
        let value = (section ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? "FF NORMAL" : value.uppercased()
    }

    var displaySubtitle: String {
        let value = (subtitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? "SAFE" : value.uppercased()
    }
}

private struct RemotePatchIndex: Codable {
    let patches: [RemotePatch]
}

/// Loads the patch catalog maintained from the Admin Dashboard and installs
/// downloaded `.3105` packages into the local library.
final class RemotePatchService: ObservableObject {
    static let shared = RemotePatchService()

    static let repoOwner = "mrcyzia-hub"
    static let repoName = "3105-patches"
    static let branch = "main"
    static let baseURL = URL(
        string: "https://raw.githubusercontent.com/\(repoOwner)/\(repoName)/\(branch)/patches/"
    )!

    @Published private(set) var patches: [RemotePatch] = []
    @Published private(set) var isLoading = false
    @Published private(set) var lastError: String?

    private let mapKey = "mrcy.remotePatchPackageMap"

    private init() {}

    @MainActor
    func refresh() async {
        if isLoading { return }
        isLoading = true
        defer { isLoading = false }
        do {
            var request = URLRequest(url: Self.baseURL.appendingPathComponent("index.json"))
            request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
            request.timeoutInterval = 30
            request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                throw URLError(.badServerResponse)
            }
            let index = try JSONDecoder().decode(RemotePatchIndex.self, from: data)
            patches = index.patches
            lastError = nil
        } catch {
            lastError = error.localizedDescription
        }
    }

    func downloadURL(for patch: RemotePatch) -> URL {
        Self.baseURL
            .appendingPathComponent("files")
            .appendingPathComponent(patch.fileName)
    }

    // MARK: - Remote → local mapping

    private var mapping: [String: String] {
        get { (UserDefaults.standard.dictionary(forKey: mapKey) as? [String: String]) ?? [:] }
        set { UserDefaults.standard.set(newValue, forKey: mapKey) }
    }

    func localProjectID(for patch: RemotePatch) -> UUID? {
        guard let raw = mapping[patch.id] else { return nil }
        return UUID(uuidString: raw)
    }

    private func setLocalProjectID(_ projectID: UUID, for patch: RemotePatch) {
        var current = mapping
        current[patch.id] = projectID.uuidString
        mapping = current
    }

    /// Returns the installed local library item for a remote patch, if any.
    func installedItem(for patch: RemotePatch, in items: [PatchLibraryItem]) -> PatchLibraryItem? {
        guard let projectID = localProjectID(for: patch) else { return nil }
        return items.first(where: { $0.id == projectID })
    }

    /// Downloads the package from the dashboard repository when needed, installs
    /// it into the local patch library and returns the local item.
    @MainActor
    func ensureInstalled(_ patch: RemotePatch, store: PatchProjectStore) async throws -> PatchLibraryItem {
        if let existing = installedItem(for: patch, in: store.items) {
            return existing
        }
        var request = URLRequest(url: downloadURL(for: patch))
        request.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        request.timeoutInterval = 180
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        let (data, response) = try await URLSession.shared.data(for: request)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw URLError(.badServerResponse)
        }
        let installedID: UUID = try await Task.detached(priority: .userInitiated) {
            let summary = try PatchPackageCodec.inspect(data)
            if summary.isPasswordProtected {
                throw PatchPackageError.invalidPasswordOrCorruptedPackage
            }
            let decoded = try PatchPackageCodec.decode(data, password: nil)
            let existingURL = PatchProjectLibrary.load()
                .first(where: { $0.id == summary.packageID })?.packageURL
            try PatchProjectLibrary.installImportedPackage(
                data: data,
                decoded: decoded,
                summary: summary,
                existingURL: existingURL
            )
            return summary.packageID
        }.value
        setLocalProjectID(installedID, for: patch)
        store.reload()
        guard let item = store.items.first(where: { $0.id == installedID }) else {
            throw PatchPackageError.invalidProject
        }
        return item
    }

    /// Applies an installed library item (workspace projects are synced first).
    nonisolated static func apply(item: PatchLibraryItem) throws {
        guard let baseProject = item.project else {
            throw PatchPackageError.invalidProject
        }
        let project = item.summary.schemaVersion >= 2 && item.canInspectContents
            ? try PatchProjectLibrary.synchronizeWorkspace(item: item)
            : baseProject
        _ = try DevicePatchService.apply(project: project)
    }
}
