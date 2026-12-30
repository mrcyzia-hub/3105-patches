import SwiftUI

/// Root of the app: MRCY External panel (license key gate disabled for now).
struct ContentView: View {
    @EnvironmentObject private var patchStore: PatchProjectStore

    var body: some View {
        PatchProjectsView()
            .tint(AppTheme.accent)
            .imageScale(.small)
            .preferredColorScheme(.dark)
            .patchStorePresentation(patchStore)
    }
}
