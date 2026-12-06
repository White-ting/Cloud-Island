import UIKit
import WebKit
import Photos

/// 整个 App 就这一页：全屏打开你自己部署的云岛网页。
/// iOS 26 以上，顶栏三颗（菜单、AI 名字、容量圈）和底下的输入框换成系统的液态玻璃（GlassHeader / GlassComposer）。
///
/// 设置都在 iPhone 的「设置 → 云岛」里（Settings.bundle）：
/// - 云岛网址：第一次打开时 App 也会问你
/// - 输入框样式：duet（左右两颗圆钮 + 中间长条）或 classic（一整条）。改完划掉 App 重开生效
final class WebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    static let serverKey = "server"
    static let styleKey = "composer"

    /// 存着的云岛网址（没填过是 nil）
    static var server: URL? {
        guard var s = UserDefaults.standard.string(forKey: serverKey)?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
        if !s.contains("://") { s = "https://" + s }
        guard let u = URL(string: s), u.host != nil, u.scheme == "https" || u.scheme == "http" else { return nil }
        return u
    }

    /// 留在 App 里打开的站：你的云岛自己，加上你在下面 extraHosts 里列的（比如前面挡了一层登录页的话，登录页的域名）。别的链接交给 Safari
    static let extraHosts = ["cloudflareaccess.com"]

    private var webView: WKWebView!
    private var statusDark = false      // 深色主题：状态栏的字换白的
    override var preferredStatusBarStyle: UIStatusBarStyle { statusDark ? .lightContent : .darkContent }
    private var saver: NativeSave?      // 存进相册
    private var glass: AnyObject?       // 顶上三颗的真玻璃（GlassHeader）
    private var composer: AnyObject?    // 底下的玻璃输入框（GlassComposer 或 GlassComposerClassic）
    private var call: CallEngine?       // 通话：这里只是个空架子，见 CallEngine.swift

    override func loadView() {
        let conf = WKWebViewConfiguration()
        conf.websiteDataStore = .default()                 // 登录状态存在 App 里，跟 Safari 分开
        conf.allowsInlineMediaPlayback = true              // 语音、视频在页面里播，不跳全屏
        conf.mediaTypesRequiringUserActionForPlayback = []
        // 页面认 UA 里的 iPhone 和 Safari；末尾加 CloudIslandApp，网页以后要区分 App 和浏览器时用
        conf.applicationNameForUserAgent = "Version/26.0 Mobile/15E148 Safari/604.1 CloudIslandApp"

        webView = WKWebView(frame: .zero, configuration: conf)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isOpaque = false                           // 网页没画出来之前透出开屏底色，不闪白
        webView.backgroundColor = UIColor(named: "LaunchBG")
        webView.scrollView.backgroundColor = UIColor(named: "LaunchBG")
        webView.scrollView.contentInsetAdjustmentBehavior = .never   // 安全区交给网页自己的 env(safe-area-inset-*)
        webView.allowsBackForwardNavigationGestures = false
        webView.scrollView.bounces = false                 // 页面是固定的，滚的只有里面的聊天记录、设置页，整页不回弹
        webView.allowsLinkPreview = false
        if #available(iOS 16.4, *) { webView.isInspectable = true }  // 插线时 Mac 上的 Safari 能调试
        let box = UIView()
        box.backgroundColor = UIColor(named: "LaunchBG")
        webView.translatesAutoresizingMaskIntoConstraints = false
        box.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: box.topAnchor),   // 铺到状态栏后面：页面自己留了刘海那块
            webView.leadingAnchor.constraint(equalTo: box.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: box.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: box.bottomAnchor),
        ])
        if #available(iOS 26.0, *) {
            let g = GlassHeader(webView: webView, in: box)
            g.onDark = { [weak self] dark in
                guard let self, self.statusDark != dark else { return }
                self.statusDark = dark
                self.setNeedsStatusBarAppearanceUpdate()
            }
            glass = g
            if UserDefaults.standard.string(forKey: Self.styleKey) == "classic" {
                composer = GlassComposerClassic(webView: webView, in: box)
            } else {
                composer = GlassComposer(webView: webView, in: box)
            }
        }
        saver = NativeSave(webView: webView)
        call = CallEngine(webView: webView)
        view = box
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        NoAccessoryBar.apply(to: webView)
        // 键盘弹起来了：聊天跟到最底下（输入框在 App 里，网页自己不知道键盘起来了）
        NotificationCenter.default.addObserver(forName: UIResponder.keyboardDidShowNotification, object: nil, queue: .main) { [weak self] _ in
            self?.relayout(stick: true)
        }
        // 在 iPhone「设置 → 云岛」里改了网址，回来时换过去
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            guard let self, let u = Self.server, self.webView.url != nil, self.webView.url?.host != u.host else { return }
            self.webView.load(URLRequest(url: u))
        }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        if webView.url == nil {
            if let u = Self.server { webView.load(URLRequest(url: u)) } else { askServer(nil) }
        }
    }

    /// 问云岛网址（第一次打开、打不开的时候）
    private func askServer(_ why: String?) {
        guard presentedViewController == nil else { return }
        let a = UIAlertController(title: "你的云岛网址",
                                  message: (why.map { $0 + "\n\n" } ?? "") + "填你部署好的云岛网页地址，比如 https://island.example.com/。以后可以在 iPhone「设置 → 云岛」里改。",
                                  preferredStyle: .alert)
        a.addTextField { t in
            t.placeholder = "https://"
            t.text = UserDefaults.standard.string(forKey: Self.serverKey)
            t.keyboardType = .URL
            t.autocapitalizationType = .none
            t.autocorrectionType = .no
        }
        a.addAction(UIAlertAction(title: "打开", style: .default) { [weak self] _ in
            guard let self else { return }
            UserDefaults.standard.set(a.textFields?.first?.text ?? "", forKey: Self.serverKey)
            if let u = Self.server { self.webView.load(URLRequest(url: u)) } else { self.askServer("这个网址不对，要以 https:// 开头。") }
        })
        present(a, animated: true)
    }

    private func relayout(stick: Bool = false) {
        guard #available(iOS 26.0, *) else { return }
        if let c = composer as? GlassComposer { c.layoutChanged(stick: stick) }
        if let c = composer as? GlassComposerClassic { c.layoutChanged(stick: stick) }
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        relayout()
    }

    // MARK: 导航：你的云岛留在 App 里，别的给 Safari

    private func isInside(_ url: URL) -> Bool {
        guard let host = url.host else { return false }
        if host == Self.server?.host { return true }
        return Self.extraHosts.contains { host == $0 || host.hasSuffix("." + $0) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        if url.scheme == "about" || url.scheme == "blob" || url.scheme == "data" { return decisionHandler(.allow) }
        if action.targetFrame?.isMainFrame == false { return decisionHandler(.allow) }   // 页面里的 iframe 照常
        if isInside(url) { return decisionHandler(.allow) }
        UIApplication.shared.open(url)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        NoAccessoryBar.apply(to: webView)
    }

    /// 连不上（网址填错、服务器没开）：问要不要改网址
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let e = error as NSError
        if e.code == NSURLErrorCancelled { return }
        askServer("打不开：" + e.localizedDescription)
    }

    /// 后台被系统收掉网页进程时（长时间没开），重新加载，不留白屏
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload()
    }

    // MARK: window.open / target=_blank：自己的在原地开，外面的给 Safari

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url {
            if isInside(url) { webView.load(action.request) } else { UIApplication.shared.open(url) }
        }
        return nil
    }

    // MARK: 麦克风（发语音）、摄像头：你的云岛要就给，iOS 自己会先问一次

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(origin.host == Self.server?.host ? .grant : .prompt)
    }

    // MARK: 网页里的 alert / confirm

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler() })
        present(a, animated: true)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        a.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
        a.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler(true) })
        present(a, animated: true)
    }
}

/// 去掉键盘上那条 ^ ∨ ✓ 输入辅助栏（它会压住输入框）。
/// 那条栏是 WKWebView 里面的 WKContentView 给的 inputAccessoryView：运行时给它换一个子类，让这个属性返回空。
/// iOS 换了实现、找不到 WKContentView 时什么都不做。
enum NoAccessoryBar {
    static func apply(to webView: WKWebView) {
        guard let content = webView.scrollView.subviews.first(where: {
            String(describing: type(of: $0)).hasPrefix("WKContent")
        }), let base = object_getClass(content) else { return }
        let name = String(cString: class_getName(base))
        if name.hasSuffix("_IslandNoBar") { return }
        let subName = name + "_IslandNoBar"
        var sub: AnyClass? = NSClassFromString(subName)
        if sub == nil {
            sub = objc_allocateClassPair(base, subName, 0)
            guard let sub,
                  let method = class_getInstanceMethod(UIResponder.self, #selector(getter: UIResponder.inputAccessoryView))
            else { return }
            let block: @convention(block) (AnyObject) -> UIView? = { _ in nil }
            class_addMethod(sub, #selector(getter: UIResponder.inputAccessoryView),
                            imp_implementationWithBlock(block), method_getTypeEncoding(method))
            objc_registerClassPair(sub)
        }
        if let sub { object_setClass(content, sub) }
    }
}

/// 存进相册：网页（全屏看图的「保存」）把文件取下来转成 data: 交过来 {id, data, name}，
/// 回 window.__ccwSaved({id, ok, err})。图片原样存，视频先写成临时文件再存。
final class NativeSave: NSObject, WKScriptMessageHandler {
    private weak var webView: WKWebView?

    init(webView: WKWebView) {
        self.webView = webView
        super.init()
        webView.configuration.userContentController.add(WeakHandler(self), name: "ccwSave")
    }

    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        guard let d = m.body as? [String: Any], let id = (d["id"] as? NSNumber)?.intValue,
              let s = d["data"] as? String, let comma = s.firstIndex(of: ",") else { return }
        let head = String(s[..<comma]), name = (d["name"] as? String) ?? ""
        guard let data = Data(base64Encoded: String(s[s.index(after: comma)...])) else { return reply(id, false, "取下来的不对") }
        let video = head.contains("video/") || name.lowercased().hasSuffix(".mp4") || name.lowercased().hasSuffix(".mov")
        PHPhotoLibrary.requestAuthorization(for: .addOnly) { st in
            guard st == .authorized || st == .limited else { return self.reply(id, false, "没有存相册的权限：设置 → 隐私 → 照片里打开") }
            var tmp: URL?
            if video {
                let u = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + (name.lowercased().hasSuffix(".mov") ? ".mov" : ".mp4"))
                do { try data.write(to: u) } catch { return self.reply(id, false, "写不了临时文件") }
                tmp = u
            }
            PHPhotoLibrary.shared().performChanges({
                let r = PHAssetCreationRequest.forAsset()
                if let u = tmp { r.addResource(with: .video, fileURL: u, options: nil) }
                else { r.addResource(with: .photo, data: data, options: nil) }
            }) { ok, err in
                if let u = tmp { try? FileManager.default.removeItem(at: u) }
                self.reply(id, ok, ok ? "" : (err?.localizedDescription ?? "没存上"))
            }
        }
    }

    private func reply(_ id: Int, _ ok: Bool, _ err: String) {
        let o: [String: Any] = ["id": id, "ok": ok, "err": err]
        guard let j = try? JSONSerialization.data(withJSONObject: o), let js = String(data: j, encoding: .utf8) else { return }
        DispatchQueue.main.async { self.webView?.evaluateJavaScript("window.__ccwSaved && window.__ccwSaved(\(js))", completionHandler: nil) }
    }
}
