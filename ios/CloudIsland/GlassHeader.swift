import UIKit
import WebKit

/// 云岛 App 的顶栏：聊天页左上角菜单、中间 AI 名字、右上角容量圈换成系统的液态玻璃。
/// 顶上三颗：≡（侧边栏）、中间 AI 名字（点了挑 AI）、右边容量圈（点了开容量）。
/// 网页里那三颗照样在原处，只是变透明；注入的脚本不停报它们的位置、名字、该不该显示，App 在同样的位置放系统玻璃，
/// 点了就替你按网页里那一颗。只在 iOS 26 以上做（UIGlassEffect）；更早的系统不注入，网页自己的按钮照常。
@available(iOS 26.0, *)
final class GlassHeader: NSObject, WKScriptMessageHandler {
    private weak var webView: WKWebView?
    private let menu = GlassHeader.makeButton("line.3.horizontal")
    private let title: UIButton = {
        var c = UIButton.Configuration.glass()
        c.baseForegroundColor = .label
        c.image = UIImage(systemName: "chevron.down", withConfiguration: UIImage.SymbolConfiguration(pointSize: 10, weight: .semibold))
        c.imagePlacement = .trailing
        c.imagePadding = 5
        c.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 14, bottom: 0, trailing: 12)
        c.titleLineBreakMode = .byTruncatingTail
        c.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { a in
            var a = a; a.font = .systemFont(ofSize: 16, weight: .semibold); return a
        }
        let b = UIButton(configuration: c)
        b.alpha = 0
        return b
    }()
    private let cap = GlassHeader.makeButton(nil)
    private let ring = RingView()                // 容量圈：外圈上下文、里圈 7 天额度，数从网页 #capBtn 的 data-c / data-w 读
    private var shown = false
    var onDark: ((Bool) -> Void)?                // 主题深浅变了：状态栏的字跟着换

    static let script = """
    (() => {
      if (window.__ydGlass) return; window.__ydGlass = true;
      const st = document.createElement('style');
      st.textContent = 'html.yd-glass .bar > #menu, html.yd-glass .bar > #aiBtn, html.yd-glass .bar > #capBtn { opacity: 0 !important; }';
      document.head.appendChild(st);
      const root = document.documentElement;
      root.classList.add('yd-glass');
      const q = (s) => document.querySelector(s);
      const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return b.width ? [b.left, b.top, b.width, b.height] : null; };
      const BG = { a: '#cddff4', b: '#f1d3cc', c: '#e6eaf1', d: '#1a2050' };
      let last = '', pend = false;
      const post = () => {
        pend = false;
        const B = document.body, wel = q('#wel');
        let ui = {}; try { ui = window.__ydUi ? __ydUi() : {}; } catch (e) {}
        const hidden = !B.classList.contains('in') || !(wel && wel.classList.contains('go')) || !!ui.nav || !!ui.sub
          || (B.classList.contains('calling') && !B.classList.contains('callmin')) || B.classList.contains('ringing') || !!q('#wdraw.on') || !!q('#avCrop') || B.classList.contains('pvon')
          || root.classList.contains('boot');
        const cap = q('.bar > #capBtn'), th = (B.className.match(/\\bth-(\\w)/) || [])[1] || '';
        const s = JSON.stringify({ menu: r(q('.bar > #menu')), title: r(q('.bar > #aiBtn')), cap: r(cap),
          rc: cap ? cap.dataset.c || '' : '', rw: cap ? cap.dataset.w || '' : '',
          text: root.classList.contains('wait') ? '' : ((q('#ainame') || {}).textContent || '').trim(), hidden,
          dark: th === 'd', bg: BG[th] || '#f2f2f7' });
        if (s !== last) { last = s; window.webkit.messageHandlers.ccwGlass.postMessage(s); }
      };
      const soon = () => { if (!pend) { pend = true; requestAnimationFrame(post); } };
      new MutationObserver(soon).observe(root, { attributes: true, subtree: true, attributeFilter: ['class', 'data-c', 'data-w'] });
      new MutationObserver(soon).observe(document.body, { childList: true, subtree: true, characterData: true });
      addEventListener('resize', soon);
      setInterval(post, 500);
      post();
    })();
    """

    /// 系统的玻璃按钮（按下去会鼓一下）
    static func makeButton(_ symbol: String?) -> UIButton {
        var c = UIButton.Configuration.glass()
        if let symbol { c.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 17, weight: .medium)) }
        c.baseForegroundColor = .label
        let b = UIButton(configuration: c)
        b.alpha = 0
        return b
    }

    init(webView: WKWebView, in box: UIView) {
        self.webView = webView
        super.init()
        let ctl = webView.configuration.userContentController
        // 刚打开时先闪一下网页版的。网页一开始加载（还没画任何东西）就先藏起网页那三颗，原生的接上以后照旧
        ctl.addUserScript(WKUserScript(source: "(() => { const d = document.documentElement; d.classList.add('yd-glass'); const st = document.createElement('style'); st.textContent = 'html.yd-glass .bar > #menu, html.yd-glass .bar > #aiBtn, html.yd-glass .bar > #capBtn { opacity: 0 !important; }'; d.appendChild(st); })();", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        ctl.addUserScript(WKUserScript(source: Self.script, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        ctl.add(WeakHandler(self), name: "ccwGlass")

        menu.addAction(UIAction { [weak self] _ in self?.press(".bar > #menu") }, for: .touchUpInside)
        title.addAction(UIAction { [weak self] _ in self?.press(".bar > #aiBtn") }, for: .touchUpInside)
        cap.addAction(UIAction { [weak self] _ in self?.press(".bar > #capBtn") }, for: .touchUpInside)
        ring.isUserInteractionEnabled = false
        ring.translatesAutoresizingMaskIntoConstraints = false
        cap.addSubview(ring)
        NSLayoutConstraint.activate([ring.centerXAnchor.constraint(equalTo: cap.centerXAnchor), ring.centerYAnchor.constraint(equalTo: cap.centerYAnchor),
                                     ring.widthAnchor.constraint(equalToConstant: 26), ring.heightAnchor.constraint(equalToConstant: 26)])
        [menu, title, cap].forEach { box.addSubview($0) }
    }

    /// "#rrggbb" → UIColor；别的写法不认
    static func color(_ hex: String) -> UIColor? {
        let h = hex.trimmingCharacters(in: .whitespaces)
        guard h.count == 7, h.hasPrefix("#"), let v = UInt32(h.dropFirst(), radix: 16) else { return nil }
        return UIColor(red: CGFloat((v >> 16) & 0xff) / 255, green: CGFloat((v >> 8) & 0xff) / 255, blue: CGFloat(v & 0xff) / 255, alpha: 1)
    }

    func userContentController(_ c: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let s = message.body as? String, let d = s.data(using: .utf8),
              let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
              let wv = webView else { return }
        let origin = wv.frame.origin
        var tc = title.configuration
        let name = o["text"] as? String ?? ""
        tc?.title = name
        title.configuration = tc
        title.isHidden = name.isEmpty          // 还没连上、名字没出来：中间那颗先不出
        func place(_ v: UIView, _ key: String) {
            guard let a = o[key] as? [Double], a.count == 4 else { return }
            v.frame = CGRect(x: origin.x + a[0], y: origin.y + a[1], width: a[2], height: a[3])
        }
        place(menu, "menu"); place(cap, "cap")
        // 中间的名字：系统字比网页宽一点，照网页那颗的宽度会把短名字挤成半个字。按自己的字量定宽，中心对准网页那颗
        if let a = o["title"] as? [Double], a.count == 4 {
            let w = min(max(ceil(title.intrinsicContentSize.width), 60), wv.bounds.width - 120)
            title.frame = CGRect(x: origin.x + a[0] + a[2] / 2 - w / 2, y: origin.y + a[1], width: w, height: a[3])
        }
        ring.set(ctx: Double(o["rc"] as? String ?? ""), week: Double(o["rw"] as? String ?? ""))

        if let hex = o["bg"] as? String, let c = Self.color(hex) { wv.superview?.backgroundColor = c }   // 状态栏那条跟主题底色走
        let style: UIUserInterfaceStyle = (o["dark"] as? Bool ?? false) ? .dark : .light
        onDark?(style == .dark)
        [menu, title, cap, ring].forEach { $0.overrideUserInterfaceStyle = style }
        let show = !(o["hidden"] as? Bool ?? true)
        if show != shown {
            shown = show
            UIView.animate(withDuration: show ? 0.22 : 0.12) { [menu, title, cap] in
                [menu, title, cap].forEach { $0.alpha = show ? 1 : 0 }
            }
            [menu, title, cap].forEach { $0.isUserInteractionEnabled = show }
        }
    }

    /// 点玻璃按钮 = 按网页里对应的那颗
    fileprivate func press(_ selector: String) {
        webView?.evaluateJavaScript("(() => { const e = document.querySelector('\(selector)'); if (e) e.click(); })()")
    }
}

/// 两圈：外圈 r10 顺时针 = 上下文，里圈 r5.6 逆时针 = 7 天额度；75 起黄/橙，90 起红
@available(iOS 26.0, *)
final class RingView: UIView {
    private let outerT = CAShapeLayer(), outer = CAShapeLayer(), innerT = CAShapeLayer(), inner = CAShapeLayer()
    private var ctx: Double?, week: Double?

    override init(frame: CGRect) {
        super.init(frame: frame)
        [outerT, outer, innerT, inner].forEach { l in
            l.fillColor = nil; l.lineCap = .round; layer.addSublayer(l)
        }
        outerT.lineWidth = 2.2; outer.lineWidth = 2.2; innerT.lineWidth = 2; inner.lineWidth = 2
    }
    required init?(coder: NSCoder) { fatalError() }

    func set(ctx: Double?, week: Double?) {
        guard ctx != self.ctx || week != self.week else { return }
        self.ctx = ctx; self.week = week
        redraw()
    }

    private static func color(_ pct: Double?, warn: (UIColor, UIColor), dark: Bool) -> CGColor {
        let p = pct ?? 0
        let blue = dark ? UIColor(red: 0.36, green: 0.62, blue: 0.95, alpha: 1) : UIColor(red: 0.24, green: 0.52, blue: 0.90, alpha: 1)
        let red = dark ? UIColor(red: 0.88, green: 0.48, blue: 0.42, alpha: 1) : UIColor(red: 0.75, green: 0.22, blue: 0.17, alpha: 1)
        return (p >= 90 ? red : p >= 75 ? (dark ? warn.1 : warn.0) : blue).cgColor
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        redraw()
    }

    private func redraw() {
        guard bounds.width > 0 else { return }
        let s = min(bounds.width, bounds.height) / 24, c = CGPoint(x: bounds.midX, y: bounds.midY)
        let dark = traitCollection.userInterfaceStyle == .dark
        let top = -CGFloat.pi / 2
        func circle(_ r: CGFloat) -> CGPath { UIBezierPath(arcCenter: c, radius: r * s, startAngle: 0, endAngle: 2 * .pi, clockwise: true).cgPath }
        func arc(_ r: CGFloat, _ pct: Double?, cw: Bool) -> CGPath? {
            guard let p = pct else { return nil }
            let a = 2 * CGFloat.pi * CGFloat(max(1.5, min(100, p)) / 100)
            return UIBezierPath(arcCenter: c, radius: r * s, startAngle: top, endAngle: cw ? top + a : top - a, clockwise: cw).cgPath
        }
        let track = UIColor.label.withAlphaComponent(0.18).cgColor
        outerT.path = circle(10); innerT.path = week == nil ? nil : circle(5.6)
        outerT.strokeColor = track; innerT.strokeColor = track
        outer.path = arc(10, ctx, cw: true); inner.path = arc(5.6, week, cw: false)
        let yellow = (UIColor(red: 0.85, green: 0.70, blue: 0.17, alpha: 1), UIColor(red: 0.94, green: 0.83, blue: 0.35, alpha: 1))
        let orange = (UIColor(red: 0.91, green: 0.51, blue: 0.23, alpha: 1), UIColor(red: 0.94, green: 0.60, blue: 0.32, alpha: 1))
        outer.strokeColor = Self.color(ctx, warn: yellow, dark: dark)
        inner.strokeColor = Self.color(week, warn: orange, dark: dark)
        [outerT, outer, innerT, inner].forEach { $0.contentsScale = traitCollection.displayScale }
    }

    override func traitCollectionDidChange(_ previous: UITraitCollection?) {
        super.traitCollectionDidChange(previous)
        setNeedsLayout()
    }
}

/// WKUserContentController 会强引用消息处理者，中间隔一层弱引用，免得循环引用
final class WeakHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ t: WKScriptMessageHandler) { target = t }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        target?.userContentController(c, didReceive: m)
    }
}
