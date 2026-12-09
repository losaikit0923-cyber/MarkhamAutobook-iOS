import Foundation
import WebKit
import Combine

@MainActor
final class WebViewEngine: NSObject, ObservableObject, WKScriptMessageHandler, WKNavigationDelegate {
    let webView: WKWebView
    unowned let store: AppStore

    @Published var currentUrl: String = "https://cityofmarkham.perfectmind.com/23651/Clients/BookMe4?widgetId=6825ea71-e5b7-4c2a-948f-9195507ad90a"
    @Published var isLoading: Bool = false
    @Published var countdownText: String = ""

    private var schedulerTimer: Timer?
    private var preparedPlanIds: Set<String> = []
    private var triggeredPlanIds: Set<String> = []
    private var lastPageRequestedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)

    init(store: AppStore) {
        self.store = store
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.defaultWebpagePreferences.allowsContentJavaScript = true

        let ucc = WKUserContentController()
        config.userContentController = ucc

        self.webView = WKWebView(frame: .zero, configuration: config)
        super.init()

        self.webView.navigationDelegate = self
        self.webView.allowsBackForwardNavigationGestures = true
        self.webView.customUserAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1"

        ucc.add(self, name: "mabBridge")
        injectBridgeAndCoreScript(into: ucc)
        startPrecisionScheduler()
    }

    private func injectBridgeAndCoreScript(into ucc: WKUserContentController) {
        let bridgeWrapperJS = """
        (function() {
            window.__mabCache = window.__mabCache || {
                activeRunJson: "null",
                savedUserEmailsJson: "[]"
            };
            window.MarkhamBridge = {
                getActiveRun: function() {
                    return window.__mabCache.activeRunJson || "null";
                },
                setActiveRun: function(jsonStr) {
                    window.__mabCache.activeRunJson = jsonStr || "null";
                    window.webkit.messageHandlers.mabBridge.postMessage({ action: "setActiveRun", data: jsonStr });
                },
                clearActiveRun: function() {
                    window.__mabCache.activeRunJson = "null";
                    window.webkit.messageHandlers.mabBridge.postMessage({ action: "clearActiveRun" });
                },
                updatePlan: function(planId, patchJson) {
                    window.webkit.messageHandlers.mabBridge.postMessage({ action: "updatePlan", planId: planId, patch: patchJson });
                },
                notify: function(title, message) {
                    window.webkit.messageHandlers.mabBridge.postMessage({ action: "notify", title: title, message: message });
                },
                reportLoginState: function(state) {
                    window.webkit.messageHandlers.mabBridge.postMessage({ action: "reportLoginState", state: state, conclusive: false });
                },
                reportLoginStateDetailed: function(state, conclusive) {
                    window.webkit.messageHandlers.mabBridge.postMessage({ action: "reportLoginState", state: state, conclusive: !!conclusive });
                },
                getSavedUserEmails: function() {
                    return window.__mabCache.savedUserEmailsJson || "[]";
                },
                getSavedUserCredential: function(email) {
                    window.webkit.messageHandlers.mabBridge.postMessage({ action: "fillCredential", email: email });
                    return "null";
                }
            };
        })();
        """
        ucc.addUserScript(WKUserScript(source: bridgeWrapperJS, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        if let jsUrl = Bundle.main.url(forResource: "markham_autobook", withExtension: "js"),
           let coreJS = try? String(contentsOf: jsUrl, encoding: .utf8) {
            ucc.addUserScript(WKUserScript(source: coreJS, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        }
    }

    func syncCacheToWebView() {
        let activeJson: String
        if let run = store.activeRun,
           let data = try? JSONEncoder().encode(run),
           let str = String(data: data, encoding: .utf8) {
            activeJson = str
        } else {
            activeJson = "null"
        }

        let emails = store.savedUsers.map { $0.email }
        let emailsJson: String
        if let data = try? JSONEncoder().encode(emails),
           let str = String(data: data, encoding: .utf8) {
            emailsJson = str
        } else {
            emailsJson = "[]"
        }

        let escapedActive = activeJson.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
        let escapedEmails = emailsJson.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")

        let js = """
        window.__mabCache = {
            activeRunJson: '\(escapedActive)',
            savedUserEmailsJson: '\(escapedEmails)'
        };
        """
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    func loadUrl(_ urlString: String) {
        guard let url = URL(string: urlString) else { return }
        lastPageRequestedAtMs = Int64(Date().timeIntervalSince1970 * 1000)
        syncCacheToWebView()
        webView.load(URLRequest(url: url))
    }

    private func startPrecisionScheduler() {
        schedulerTimer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.onSchedulerTick()
            }
        }
    }

    private func onSchedulerTick() {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        if let nextPlan = store.plans.first(where: { !$0.paused && !$0.isFinished && $0.runAtMs > nowMs }) {
            let diffSec = max(0, (nextPlan.runAtMs - nowMs) / 1000)
            let h = diffSec / 3600
            let m = (diffSec % 3600) / 60
            let s = diffSec % 60
            countdownText = String(format: "下個搶位：%@（%02d:%02d:%02d）", nextPlan.activityName, h, m, s)
        } else if let run = store.activeRun {
            if run.watchUntilMs > nowMs {
                countdownText = "等位監控中：\(run.plan.activityName)"
            } else {
                countdownText = "執行中：\(run.plan.activityName)"
            }
        } else {
            countdownText = ""
        }

        if var run = store.activeRun, run.watchUntilMs > 0 {
            if nowMs > run.watchUntilMs {
                store.clearActiveRun()
                store.patchPlan(id: run.plan.id, patch: ["status": "失敗", "note": "等位 2 小時都未有位放出"])
                store.sendNotification(title: "Markham AutoBook", body: "「\(run.plan.activityName)」等位 2 小時都未有位放出。")
                return
            }
            if run.lastWatchCheckMs > 0 && (nowMs - run.lastWatchCheckMs) >= 32_000 {
                run.watchCheckCount += 1
                run.lastWatchCheckMs = nowMs
                store.setActiveRun(run)
                syncCacheToWebView()
                let formatter = DateFormatter()
                formatter.dateFormat = "HH:mm:ss"
                let timeStr = formatter.string(from: Date())
                store.patchPlan(id: run.plan.id, patch: ["status": "等位中 · 已檢查 \(run.watchCheckCount) 次 · 最後 \(timeStr)"])
                webView.evaluateJavaScript("if(window.__markhamAutoBook){window.__markhamAutoBook.resetRunGuardForWatchTick();}", completionHandler: nil)
                loadUrl(run.plan.detailUrl)
            }
            return
        }

        for plan in store.plans where !plan.paused && !plan.isFinished {
            let prepMs = plan.runAtMs - 5 * 60 * 1000

            if nowMs >= prepMs && nowMs < plan.runAtMs && !preparedPlanIds.contains(plan.id) {
                preparedPlanIds.insert(plan.id)
                startPlanExecution(plan: plan, mode: "prepare")
                return
            }

            if nowMs >= plan.runAtMs && (nowMs - plan.runAtMs) < 15 * 60 * 1000 && !triggeredPlanIds.contains(plan.id) {
                let existing = store.activeRun
                let canTakeOver = existing == nil ||
                    (existing?.plan.id == plan.id && existing?.mode == "prepare" && existing?.stage == "detail" && existing?.registerClicked == false)

                if canTakeOver {
                    triggeredPlanIds.insert(plan.id)
                    startPlanExecution(plan: plan, mode: "run")
                    return
                }
            }
        }
    }

    func startPlanExecution(plan: Plan, mode: String) {
        var mutablePlan = plan
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        if mode == "run" && (mutablePlan.locationId == nil || mutablePlan.locationId!.isEmpty),
           let dUrl = URL(string: mutablePlan.detailUrl) {
            Task {
                if let (data, _) = try? await URLSession.shared.data(from: dUrl),
                   let html = String(data: data, encoding: .utf8),
                   let locId = extractLocationId(from: html) {
                    mutablePlan.locationId = locId
                    store.addOrUpdatePlan(mutablePlan)
                }
                executeJumpOrLoad(plan: mutablePlan, mode: mode, nowMs: nowMs)
            }
        } else {
            executeJumpOrLoad(plan: mutablePlan, mode: mode, nowMs: nowMs)
        }
    }

    private func executeJumpOrLoad(plan: Plan, mode: String, nowMs: Int64) {
        if mode == "run", let pUrl = plan.participantsUrl() {
            let run = ActiveRun(
                plan: plan,
                mode: "run",
                startedAt: nowMs,
                stage: "detail",
                registerClicked: true,
                directJumped: true
            )
            store.setActiveRun(run)
            store.patchPlan(id: plan.id, patch: ["status": "進行中", "note": "開閘直跳參加者頁…"])
            loadUrl(pUrl)
        } else {
            let run = ActiveRun(
                plan: plan,
                mode: mode,
                startedAt: nowMs,
                stage: "detail"
            )
            store.setActiveRun(run)
            store.patchPlan(id: plan.id, patch: ["status": mode == "prepare" ? "預熱中" : "進行中", "note": "載入詳情頁…"])
            loadUrl(plan.detailUrl)
        }
    }

    func stopCurrentRun() {
        store.clearActiveRun()
        webView.evaluateJavaScript("if(window.__markhamAutoBook){window.__markhamAutoBook.stopRun();}", completionHandler: nil)
    }

    private func extractLocationId(from html: String) -> String? {
        guard let hrefRange = html.range(of: #"href="([^"]*BookMe4EventParticipants[^"]*)""#, options: [.regularExpression, .caseInsensitive]) else {
            return nil
        }
        let rawHref = String(html[hrefRange]).replacingOccurrences(of: "&amp;", with: "&")
        guard let locRange = rawHref.range(of: #"(?:^|[?&])locationId=([^&"'\s]+)"#, options: .regularExpression) else {
            return nil
        }
        let match = String(rawHref[locRange])
        return match.components(separatedBy: "=").last
    }

    func parseCurrentDetailPage() async -> DetailInfo? {
        let js = "window.__markhamAutoBook ? JSON.stringify(window.__markhamAutoBook.parseDetailPage()) : null;"
        guard let res = try? await webView.evaluateJavaScript(js) as? String,
              let data = res.data(using: .utf8),
              let info = try? JSONDecoder().decode(DetailInfo.self, from: data) else {
            return nil
        }
        return info
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        isLoading = true
        currentUrl = webView.url?.absoluteString ?? currentUrl
        syncCacheToWebView()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isLoading = false
        currentUrl = webView.url?.absoluteString ?? currentUrl
        syncCacheToWebView()

        if var run = store.activeRun {
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            if run.watchUntilMs > 0 {
                run.lastWatchCheckMs = nowMs
                store.setActiveRun(run)
                syncCacheToWebView()
            }
            if run.stage == "detail" && !run.registerClicked,
               let planData = try? JSONEncoder().encode(run.plan),
               let planJson = String(data: planData, encoding: .utf8) {
                let escaped = planJson.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "'", with: "\\'")
                let js = "if(window.__markhamAutoBook){window.__markhamAutoBook.startRun('\(escaped)', '\(run.mode)', \(lastPageRequestedAtMs));}"
                webView.evaluateJavaScript(js, completionHandler: nil)
            }
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "mabBridge",
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else { return }

        switch action {
        case "setActiveRun":
            if let json = body["data"] as? String,
               let data = json.data(using: .utf8),
               let run = try? JSONDecoder().decode(ActiveRun.self, from: data) {
                store.setActiveRun(run)
                syncCacheToWebView()
            }
        case "clearActiveRun":
            store.clearActiveRun()
            syncCacheToWebView()
        case "updatePlan":
            if let planId = body["planId"] as? String,
               let patchStr = body["patch"] as? String,
               let data = patchStr.data(using: .utf8),
               let patch = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                store.patchPlan(id: planId, patch: patch)
            }
        case "notify":
            let title = body["title"] as? String ?? "Markham AutoBook"
            let msg = body["message"] as? String ?? ""
            store.sendNotification(title: title, body: msg)
        case "reportLoginState":
            let state = body["state"] as? String ?? "unknown"
            let conclusive = body["conclusive"] as? Bool ?? false
            store.mergeLoginState(newState: state, conclusive: conclusive)
        case "fillCredential":
            guard let url = webView.url?.path, url.range(of: "MemberRegistration/MemberSignIn", options: .caseInsensitive) != nil,
                  let email = body["email"] as? String,
                  let user = store.savedUsers.first(where: { $0.email == email }) else { return }
            let eEsc = user.email.replacingOccurrences(of: "'", with: "\\'")
            let pEsc = user.password.replacingOccurrences(of: "'", with: "\\'")
            let fillJS = """
            if (window.__markhamAutoBookTest && window.__markhamAutoBookTest.fillLoginForm) {
                window.__markhamAutoBookTest.fillLoginForm('\(eEsc)', '\(pEsc)');
            }
            """
            webView.evaluateJavaScript(fillJS, completionHandler: nil)
        default:
            break
        }
    }
}
