import SwiftUI

/// The app is focused on one thing only: `.3105` patch packages with MRCY branding.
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
