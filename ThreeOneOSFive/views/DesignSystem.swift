import SwiftUI

// MARK: - Aurora theme

enum AppTheme {
    /// Primary brand color — electric indigo.
    static let accent = Color(
        uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.55, green: 0.47, blue: 1.00, alpha: 1.00)
                : UIColor(red: 0.35, green: 0.27, blue: 0.86, alpha: 1.00)
        }
    )
    /// Secondary brand color — aurora cyan.
    static let accentSecondary = Color(
        uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.24, green: 0.84, blue: 0.93, alpha: 1.00)
                : UIColor(red: 0.05, green: 0.56, blue: 0.68, alpha: 1.00)
        }
    )
    /// Soft highlight used for icon wells and badges.
    static let accentSoft = Color(
        uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.55, green: 0.47, blue: 1.00, alpha: 0.18)
                : UIColor(red: 0.35, green: 0.27, blue: 0.86, alpha: 0.12)
        }
    )
    static let pageBackground = Color(uiColor: .systemBackground)
    static let consoleBackground = Color(uiColor: .secondarySystemBackground)
    static let pageInset: CGFloat = 16
    static let rowIconSize: CGFloat = 17
    static let rowIconFrame: CGFloat = 28
    static let fileRowIconSize: CGFloat = 17
    static let fileRowIconFrame: CGFloat = 30
    static let fileRowHeight: CGFloat = 60
    static let appIconSize: CGFloat = 32
    static let emptyIconSize: CGFloat = 30
    static let selectionIconSize: CGFloat = 18
    static let contentCardCornerRadius: CGFloat = 22
    static let contentCardInset: CGFloat = 16
    static let contentCardPadding: CGFloat = 16

    /// Full-screen aurora gradient.
    static let backgroundGradient = LinearGradient(
        colors: [
            Color(uiColor: UIColor { traits in
                traits.userInterfaceStyle == .dark
                    ? UIColor(red: 0.05, green: 0.05, blue: 0.11, alpha: 1.00)
                    : UIColor(red: 0.95, green: 0.94, blue: 1.00, alpha: 1.00)
            }),
            Color(uiColor: UIColor { traits in
                traits.userInterfaceStyle == .dark
                    ? UIColor(red: 0.07, green: 0.07, blue: 0.16, alpha: 1.00)
                    : UIColor(red: 0.90, green: 0.95, blue: 1.00, alpha: 1.00)
            }),
            Color(uiColor: UIColor { traits in
                traits.userInterfaceStyle == .dark
                    ? UIColor(red: 0.03, green: 0.04, blue: 0.09, alpha: 1.00)
                    : UIColor(red: 0.97, green: 0.97, blue: 1.00, alpha: 1.00)
            })
        ],
        startPoint: .topLeading,
        endPoint: .bottomTrailing
    )

    /// Translucent card surface.
    static let cardFill = Color(
        uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 1.00, green: 1.00, blue: 1.00, alpha: 0.07)
                : UIColor(red: 1.00, green: 1.00, blue: 1.00, alpha: 0.86)
        }
    )

    static let cardStroke = Color(
        uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 1.00, green: 1.00, blue: 1.00, alpha: 0.10)
                : UIColor(red: 0.20, green: 0.18, blue: 0.45, alpha: 0.10)
        }
    )

    static let brandGradient = LinearGradient(
        colors: [accent, accentSecondary],
        startPoint: .topLeading,
        endPoint: .bottomTrailing
    )
}

// MARK: - Background

/// Aurora gradient backdrop with two soft color glows.
struct AppBackground: View {
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        ZStack {
            AppTheme.backgroundGradient
            GeometryReader { proxy in
                Circle()
                    .fill(AppTheme.accent.opacity(colorScheme == .dark ? 0.28 : 0.18))
                    .frame(width: proxy.size.width * 0.9)
                    .blur(radius: 90)
                    .offset(x: -proxy.size.width * 0.35, y: -proxy.size.height * 0.28)
                Circle()
                    .fill(AppTheme.accentSecondary.opacity(colorScheme == .dark ? 0.18 : 0.14))
                    .frame(width: proxy.size.width * 0.8)
                    .blur(radius: 100)
                    .offset(x: proxy.size.width * 0.4, y: proxy.size.height * 0.45)
            }
        }
        .ignoresSafeArea()
        .accessibilityHidden(true)
    }
}

extension View {
    /// Puts the app's aurora gradient behind this view.
    func appScreenBackground() -> some View {
        background(AppBackground())
    }
}

// MARK: - Cards

struct AppCardBorder: View {
    var body: some View {
        RoundedRectangle(
            cornerRadius: AppTheme.contentCardCornerRadius,
            style: .continuous
        )
        .strokeBorder(AppTheme.cardStroke, lineWidth: 0.8)
        .accessibilityHidden(true)
    }
}

struct AppCardModifier: ViewModifier {
    var padding: CGFloat = 14

    func body(content: Content) -> some View {
        content
            .padding(padding)
            .background(
                RoundedRectangle(
                    cornerRadius: AppTheme.contentCardCornerRadius,
                    style: .continuous
                )
                .fill(AppTheme.cardFill)
            )
            .overlay(AppCardBorder())
    }
}

extension View {
    /// Wraps the content in a translucent aurora card.
    func appCard(padding: CGFloat = 14) -> some View {
        modifier(AppCardModifier(padding: padding))
    }
}

// MARK: - Icons

struct AppRowIcon: View {
    let systemName: String
    var tint: Color = AppTheme.accent
    var symbolSize: CGFloat = AppTheme.rowIconSize
    var frameSize: CGFloat = AppTheme.rowIconFrame

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: frameSize * 0.3, style: .continuous)
                .fill(
                    LinearGradient(
                        colors: [tint.opacity(0.9), tint.opacity(0.55)],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )
            Image(systemName: systemName)
                .font(.system(size: symbolSize, weight: .semibold))
                .foregroundStyle(.white)
        }
        .frame(width: frameSize, height: frameSize)
        .shadow(color: tint.opacity(0.35), radius: 6, x: 0, y: 3)
        .accessibilityHidden(true)
    }
}

// MARK: - Search field

struct AppSearchField: View {
    @Binding var text: String
    let prompt: String
    let clearLabel: String

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(AppTheme.accent)
                .accessibilityHidden(true)

            TextField(prompt, text: $text)
                .font(.body)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)

            if !text.isEmpty {
                Button {
                    text = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(.tertiary)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(clearLabel)
            }
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 40)
        .background(
            AppTheme.cardFill,
            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(AppTheme.cardStroke, lineWidth: 0.8)
        )
        .padding(.horizontal, AppTheme.pageInset)
        .padding(.vertical, 8)
    }
}

// MARK: - Logo

struct AppLogo: View {
    var size: CGFloat = 44

    var body: some View {
        Group {
            if let icon = UIImage(named: "AppIcon60x60")
                ?? Bundle.main.path(forResource: "AppIcon60x60@2x", ofType: "png").flatMap(UIImage.init(contentsOfFile:))
                ?? UIImage(named: "AppIcon") {
                Image(uiImage: icon)
                    .resizable()
                    .scaledToFill()
            } else {
                Image(systemName: "shippingbox.fill")
                    .font(.system(size: size * 0.42, weight: .bold))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(AppTheme.brandGradient)
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
        .shadow(color: AppTheme.accent.opacity(0.35), radius: 10, x: 0, y: 5)
        .accessibilityHidden(true)
    }
}
