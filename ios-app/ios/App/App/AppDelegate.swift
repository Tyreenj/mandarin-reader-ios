import UIKit
import WebKit
import Capacitor

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?
    private let screenCover = ScreenCover()

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        recordSigningExpiry()
        // The pages save their background colour (js/config.js); this hears about each change.
        NotificationCenter.default.addObserver(self, selector: #selector(matchPageColour),
                                               name: UserDefaults.didChangeNotification, object: nil)
        // Capacitor puts back its own setting when the first screen has loaded, so apply ours after that too.
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.matchPageColour() }
        return true
    }

    // Sets up the web view: its own background gets the colour of the pages (left alone it is black in
    // dark mode), and changes of screen are covered (ScreenCover, below).
    @objc private func matchPageColour() {
        DispatchQueue.main.async {
            guard let webView = (self.window?.rootViewController as? CAPBridgeViewController)?.webView else { return }
            self.screenCover.watch(webView)
            let saved = UserDefaults.standard.string(forKey: "CapacitorStorage.mr_paper") ?? ""
            let colour = self.colour(fromHex: saved) ?? UIColor { traits in
                // Before any page has said: the standard light and dark page colours.
                traits.userInterfaceStyle == .dark
                    ? UIColor(red: 17 / 255, green: 18 / 255, blue: 20 / 255, alpha: 1)
                    : UIColor(red: 242 / 255, green: 240 / 255, blue: 230 / 255, alpha: 1)
            }
            webView.isOpaque = false
            webView.backgroundColor = colour
            webView.scrollView.backgroundColor = colour
            webView.underPageBackgroundColor = colour
            self.window?.backgroundColor = colour
        }
    }

    private func colour(fromHex hex: String) -> UIColor? {
        guard hex.count == 7, hex.hasPrefix("#"), let value = UInt32(hex.dropFirst(), radix: 16) else { return nil }
        return UIColor(red: CGFloat((value >> 16) & 0xFF) / 255, green: CGFloat((value >> 8) & 0xFF) / 255,
                       blue: CGFloat(value & 0xFF) / 255, alpha: 1)
    }

    // A sideloaded app stops opening when its signing profile runs out (7 days with a free Apple
    // ID). The date is inside the profile the installer adds to the app. It is passed to the web
    // pages through the storage the Preferences plugin reads, so they can warn beforehand.
    private func recordSigningExpiry() {
        let key = "CapacitorStorage.mr_signing_expires"
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let file = try? Data(contentsOf: url),
              let start = file.range(of: Data("<?xml".utf8)),
              let end = file.range(of: Data("</plist>".utf8), options: [], in: start.lowerBound..<file.endIndex),
              let plist = try? PropertyListSerialization.propertyList(from: file.subdata(in: start.lowerBound..<end.upperBound), options: [], format: nil),
              let profile = plist as? [String: Any],
              let expires = profile["ExpirationDate"] as? Date else {
            UserDefaults.standard.removeObject(forKey: key)
            return
        }
        UserDefaults.standard.set(ISO8601DateFormatter().string(from: expires), forKey: key)
    }

    func applicationWillResignActive(_ application: UIApplication) {
        // Sent when the application is about to move from active to inactive state. This can occur for certain types of temporary interruptions (such as an incoming phone call or SMS message) or when the user quits the application and it begins the transition to the background state.
        // Use this method to pause ongoing tasks, disable timers, and invalidate graphics rendering callbacks. Games should use this method to pause the game.
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        // Use this method to release shared resources, save user data, invalidate timers, and store enough application state information to restore your application to its current state in case it is terminated later.
        // If your application supports background execution, this method is called instead of applicationWillTerminate: when the user quits.
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        // Called as part of the transition from the background to the active state; here you can undo many of the changes made on entering the background.
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        matchPageColour()
    }

    func applicationWillTerminate(_ application: UIApplication) {
        // Called when the application is about to terminate. Save data if appropriate. See also applicationDidEnterBackground:.
    }

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        // Called when the app was launched with a url. Feel free to add additional processing here,
        // but if you want the App API to support tracking app url opens, make sure to keep this call
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        // Called when the app was launched with an activity, including Universal Links.
        // Feel free to add additional processing here, but if you want the App API to support
        // tracking app url opens, make sure to keep this call
        return ApplicationDelegateProxy.shared.application(application, continue: userActivity, restorationHandler: restorationHandler)
    }

}

// Every screen of the app is a page of its own, and while the next one loads there is nothing to
// show, which looks like a flash. So when a page starts to load, a picture of the screen being left
// is laid over the web view, and taken away once the new page has had a moment to draw.
final class ScreenCover {
    private weak var webView: WKWebView?
    private var observation: NSKeyValueObservation?
    private var picture: UIView?
    private var change = 0          // counts changes of screen, so an old timer can't uncover a newer one

    func watch(_ webView: WKWebView) {
        guard webView !== self.webView else { return }
        self.webView = webView
        // Told the moment loading starts, while the old screen is still there to be pictured.
        observation = webView.observe(\.isLoading) { [weak self] view, _ in
            guard let self = self else { return }
            if view.isLoading { self.cover(view) } else { self.uncover(after: 0.2) }
        }
    }

    private func cover(_ webView: WKWebView) {
        change += 1
        // If one load follows straight after another, keep the picture of the last complete screen.
        if picture == nil, let taken = webView.snapshotView(afterScreenUpdates: false) {
            taken.frame = webView.bounds
            taken.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            webView.addSubview(taken)
            picture = taken
        }
        uncover(after: 3)           // never leave the picture up if a page fails to finish loading
    }

    private func uncover(after seconds: TimeInterval) {
        let current = change
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in
            guard let self = self, self.change == current else { return }
            self.picture?.removeFromSuperview()
            self.picture = nil
        }
    }
}
