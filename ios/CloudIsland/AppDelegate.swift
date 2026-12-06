// 云岛 App：一个全屏的 WKWebView，打开你自己部署的云岛网页；iOS 26 以上顶栏和输入框换成系统的液态玻璃。
// 网页改了 App 不用重装；App 自己只管网页管不到的：玻璃顶栏和输入框、键盘上的 ^ ∨ ✓ 泡泡、开屏底色、外链交给 Safari、麦克风权限、存相册。
// 免费 Apple 账号签名的话，7 天后要插线重装一次。
// iOS 27 起不走 UIScene 的 App 打开就退，所以窗口在 SceneDelegate 里建
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let c = UISceneConfiguration(name: "Default", sessionRole: session.role)
        c.delegateClass = SceneDelegate.self
        return c
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
               options connectionOptions: UIScene.ConnectionOptions) {
        guard let ws = scene as? UIWindowScene else { return }
        let w = UIWindow(windowScene: ws)
        w.backgroundColor = UIColor(named: "LaunchBG")
        w.rootViewController = WebViewController()
        w.makeKeyAndVisible()
        window = w
    }
}
