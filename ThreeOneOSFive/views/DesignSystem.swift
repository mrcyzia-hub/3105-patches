import SwiftUI

// MARK: - MRCY External theme (black + neon purple)

enum AppTheme {
    /// Primary brand color — neon purple.
    static let accent = Color(
        uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.72, green: 0.36, blue: 1.00, alpha: 1.00)
                : UIColor(red: 0.52, green: 0.18, blue: 0.86, alpha: 1.00)
        }
    )
    /// Secondary brand color — electric magenta.
    static let accentSecondary = Color(
        uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.92, green: 0.42, blue: 1.00, alpha: 1.00)
                : UIColor(red: 0.70, green: 0.22, blue: 0.88, alpha: 1.00)
        }
    )
    /// Soft purple wash for icon wells and badges.
    static let accentSoft = Color(
        uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.72, green: 0.36, blue: 1.00, alpha: 0.20)
                : UIColor(red: 0.52, green: 0.18, blue: 0.86, alpha: 0.12)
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

    /// Deep black-to-violet screen gradient.
    static let backgroundGradient = LinearGradient(
        colors: [
            Color(red: 0.055, green: 0.020, blue: 0.095),
            Color(red: 0.085, green: 0.025, blue: 0.155),
            Color(red: 0.025, green: 0.010, blue: 0.045)
        ],
        startPoint: .top,
        endPoint: .bottom
    )

    /// Dark translucent purple card surface.
    static let cardFill = Color(
        uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.10, green: 0.055, blue: 0.17, alpha: 0.88)
                : UIColor(red: 1.00, green: 1.00, blue: 1.00, alpha: 0.90)
        }
    )

    static let cardStroke = Color(
        uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(red: 0.66, green: 0.34, blue: 1.00, alpha: 0.55)
                : UIColor(red: 0.42, green: 0.16, blue: 0.72, alpha: 0.25)
        }
    )

    /// Neon purple → magenta brand gradient.
    static let brandGradient = LinearGradient(
        colors: [accent, accentSecondary],
        startPoint: .topLeading,
        endPoint: .bottomTrailing
    )

    /// Metallic silver gradient for the MRCY wordmark.
    static let metalGradient = LinearGradient(
        colors: [
            Color(white: 0.98),
            Color(white: 0.72),
            Color(white: 0.95),
            Color(white: 0.60)
        ],
        startPoint: .top,
        endPoint: .bottom
    )
}

// MARK: - Background

/// Pitch-black backdrop with violet glows and diagonal lightning streaks.
struct AppBackground: View {
    var body: some View {
        ZStack {
            AppTheme.backgroundGradient
            GeometryReader { proxy in
                let w = proxy.size.width
                let h = proxy.size.height

                Circle()
                    .fill(AppTheme.accent.opacity(0.34))
                    .frame(width: w * 0.95)
                    .blur(radius: 90)
                    .offset(x: -w * 0.28, y: -h * 0.30)

                Circle()
                    .fill(AppTheme.accentSecondary.opacity(0.22))
                    .frame(width: w * 0.85)
                    .blur(radius: 100)
                    .offset(x: w * 0.35, y: h * 0.42)

                // Diagonal lightning streaks (top-left → center, top-right → center)
                Group {
                    streak(width: w * 1.25, height: 5, opacity: 0.55)
                        .offset(x: -w * 0.18, y: -h * 0.30)
                    streak(width: w * 0.9, height: 3, opacity: 0.40)
                        .offset(x: w * 0.12, y: -h * 0.26)
                    streak(width: w * 1.1, height: 4, opacity: 0.35)
                        .offset(x: -w * 0.10, y: -h * 0.20)
                    streak(width: w * 1.3, height: 5, opacity: 0.45)
                        .offset(x: w * 0.22, y: h * 0.34)
                    streak(width: w * 1.0, height: 3, opacity: 0.32)
                        .offset(x: w * 0.05, y: h * 0.30)
                }
                .rotationEffect(.degrees(-28))
            }
        }
        .ignoresSafeArea()
        .accessibilityHidden(true)
    }

    private func streak(width: CGFloat, height: CGFloat, opacity: Double) -> some View {
        Capsule()
            .fill(
                LinearGradient(
                    colors: [
                        AppTheme.accent.opacity(0),
                        AppTheme.accentSecondary.opacity(opacity),
                        AppTheme.accent.opacity(0)
                    ],
                    startPoint: .leading,
                    endPoint: .trailing
                )
            )
            .frame(width: width, height: height)
            .blur(radius: height * 0.8)
    }
}

extension View {
    /// Puts the MRCY backdrop behind this view.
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
        .strokeBorder(
            LinearGradient(
                colors: [
                    AppTheme.accent.opacity(0.85),
                    AppTheme.accent.opacity(0.20),
                    AppTheme.accentSecondary.opacity(0.65)
                ],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            ),
            lineWidth: 1
        )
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
            .shadow(color: AppTheme.accent.opacity(0.22), radius: 12, x: 0, y: 4)
    }
}

extension View {
    /// Wraps the content in a neon-edged MRCY card.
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
            Circle()
                .fill(
                    RadialGradient(
                        colors: [
                            tint.opacity(0.35),
                            Color(red: 0.09, green: 0.04, blue: 0.16)
                        ],
                        center: .center,
                        startRadius: 2,
                        endRadius: frameSize
                    )
                )
            Circle()
                .strokeBorder(
                    LinearGradient(
                        colors: [tint, tint.opacity(0.30), Color(red: 0.92, green: 0.42, blue: 1.0)],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    ),
                    lineWidth: max(1.5, frameSize * 0.055)
                )
            Image(systemName: systemName)
                .font(.system(size: symbolSize, weight: .semibold))
                .foregroundStyle(
                    LinearGradient(
                        colors: [Color(white: 1.0), tint],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
        }
        .frame(width: frameSize, height: frameSize)
        .shadow(color: tint.opacity(0.65), radius: 8, x: 0, y: 0)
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
                .font(.system(size: 14, weight: .bold))
                .foregroundStyle(AppTheme.accent)
                .accessibilityHidden(true)

            TextField(prompt, text: $text)
                .font(.subheadline.weight(.medium))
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
        .padding(.horizontal, 13)
        .frame(minHeight: 42)
        .background(
            Capsule().fill(AppTheme.cardFill)
        )
        .overlay(
            Capsule().strokeBorder(AppTheme.cardStroke, lineWidth: 1)
        )
        .shadow(color: AppTheme.accent.opacity(0.28), radius: 10, x: 0, y: 3)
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
                ZStack {
                    Circle().fill(Color(red: 0.08, green: 0.03, blue: 0.14))
                    Image(systemName: "crown.fill")
                        .font(.system(size: size * 0.46, weight: .bold))
                        .foregroundStyle(AppTheme.brandGradient)
                }
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .overlay(
            Circle().strokeBorder(AppTheme.brandGradient, lineWidth: max(1.5, size * 0.045))
        )
        .shadow(color: AppTheme.accent.opacity(0.75), radius: 10, x: 0, y: 0)
        .accessibilityHidden(true)
    }
}

// MARK: - MRCY brand wordmark

/// Crown + "MRCY EXTERNAL" + tagline lockup.
struct MRCYWordmark: View {
    var compact: Bool = false

    var body: some View {
        VStack(spacing: compact ? 2 : 4) {
            Image(systemName: "crown.fill")
                .font(.system(size: compact ? 22 : 32, weight: .black))
                .foregroundStyle(AppTheme.brandGradient)
                .shadow(color: AppTheme.accent.opacity(0.9), radius: 10, x: 0, y: 0)

            Text("MRCY")
                .font(.system(size: compact ? 34 : 46, weight: .black, design: .rounded))
                .italic()
                .kerning(2)
                .foregroundStyle(AppTheme.metalGradient)
                .shadow(color: AppTheme.accent.opacity(0.65), radius: 12, x: 0, y: 0)

            Text("EXTERNAL")
                .font(.system(size: compact ? 13 : 16, weight: .heavy, design: .rounded))
                .kerning(compact ? 5 : 7)
                .foregroundStyle(AppTheme.brandGradient)
                .shadow(color: AppTheme.accent.opacity(0.75), radius: 8, x: 0, y: 0)

            if !compact {
                Text("PLAY SMOOTH • STAY SAFE")
                    .font(.system(size: 10, weight: .semibold, design: .rounded))
                    .kerning(2.4)
                    .foregroundStyle(.white.opacity(0.82))
                    .padding(.top, 2)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("MRCY External")
    }
}
