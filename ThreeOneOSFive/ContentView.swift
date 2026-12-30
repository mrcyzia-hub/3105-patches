import SwiftUI

/// The app is now focused on one thing only: `.3105` patch packages.
struct ContentView: View {
    @EnvironmentObject private var patchStore: PatchProjectStore

    var body: some View {
        PatchProjectsView()
            .tint(AppTheme.accent)
            .imageScale(.small)
            .patchStorePresentation(patchStore)
    }
}
