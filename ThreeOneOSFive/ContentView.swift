import SwiftUI

/// Root of the app: a valid license key is required before the MRCY External panel.
struct ContentView: View {
    @EnvironmentObject private var patchStore: PatchProjectStore
    @StateObject private var license = LicenseManager()

    var body: some View {
        ZStack {
            if license.state == .active {
                PatchProjectsView()
                    .transition(.opacity)
            } else if license.state == .locked {
                KeyGateView()
                    .transition(.opacity)
            } else {
                AppBackground()
                    .overlay(ProgressView().tint(AppTheme.accent))
                    .transition(.opacity)
            }
        }
        .animation(.easeInOut(duration: 0.22), value: license.state)
        .tint(AppTheme.accent)
        .imageScale(.small)
        .preferredColorScheme(.dark)
        .environmentObject(license)
        .patchStorePresentation(patchStore)
        .task { await license.verifySaved() }
    }
}
