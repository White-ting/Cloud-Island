import UIKit
import WebKit

/// 通话：这里是个空架子，留给你自己接。
///
/// 为什么要原生通话：网页一进后台就被 iOS 冻住，录音、播放、收回复全停。想锁屏、切出去也接着打，
/// 声音这头（录音 → 认字 → 送给 TA → 放 TA 的回复）就得在 App 里做。
///
/// 约好的接口（网页那边要你自己加对应的按钮和界面）：
/// - 网页 → App：`window.webkit.messageHandlers.ccwCall.postMessage({ op: "start", agent: "AI 的名字" })`，
///   挂断 `{ op: "stop" }`，让 TA 别说了 `{ op: "cut" }`。
/// - App → 网页：`window.__ccwCall({ state: "listening" | "thinking" | "speaking" | "ended" })`，
///   想让网页显示字幕可以再加 `{ me: "你说的", ai: "TA 说的" }` 这样的字段。
///
/// 自己接的话大概要做这几件：
/// 1. Info.plist 已经开了 UIBackgroundModes 的 audio，引擎一直跑着，锁屏也能打；
/// 2. AVAudioEngine 录音（开 voice processing 回声消除，TA 说话时也能听见你插话）；
/// 3. 判断开口和说完（比底噪高一截算开口，低下去一秒左右算说完），这一段送去认字；
/// 4. 认出来的字送给 TA，TA 的回复合成语音一句句放；
/// 5. TA 说话时你开口，就停播放、作废这一轮，转去听你。
/// 认字、合成用哪家、后端怎么接，看你自己的云岛后端。
final class CallEngine: NSObject, WKScriptMessageHandler {
    private weak var webView: WKWebView?

    init(webView: WKWebView) {
        self.webView = webView
        super.init()
        webView.configuration.userContentController.add(WeakHandler(self), name: "ccwCall")
    }

    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        guard let o = m.body as? [String: Any], let op = o["op"] as? String else { return }
        switch op {
        case "start":
            // 还没接：直接告诉网页这通打不了
            emit(["state": "ended", "err": "这个 App 还没接通话，见 ios/CloudIsland/CallEngine.swift"])
        case "stop", "cut":
            emit(["state": "ended"])
        default:
            break
        }
    }

    private func emit(_ o: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: o), let js = String(data: data, encoding: .utf8) else { return }
        DispatchQueue.main.async {
            self.webView?.evaluateJavaScript("window.__ccwCall && window.__ccwCall(\(js))")
        }
    }
}
