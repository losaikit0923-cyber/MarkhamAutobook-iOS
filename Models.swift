import Foundation

struct Plan: Codable, Identifiable, Equatable {
    var id: String = UUID().uuidString
    var activityName: String
    var classId: String?
    var occurrenceDate: String?
    var widgetId: String?
    var locationId: String?
    var detailUrl: String
    var runAtMs: Int64
    var status: String = "未開始"
    var note: String = ""
    var paused: Bool = false
    var createdAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)

    var isFinished: Bool {
        status == "已完成" || status == "失敗"
    }

    func participantsUrl() -> String? {
        guard let classId = classId, !classId.isEmpty,
              let occ = occurrenceDate, occ.range(of: "^\\d{8}$", options: .regularExpression) != nil,
              let widgetId = widgetId, !widgetId.isEmpty else {
            return nil
        }
        var components = URLComponents(string: "https://cityofmarkham.perfectmind.com/Clients/BookMe4EventParticipants")!
        var items = [
            URLQueryItem(name: "eventId", value: classId),
            URLQueryItem(name: "occurrenceDate", value: occ),
            URLQueryItem(name: "widgetId", value: widgetId)
        ]
        if let loc = locationId, !loc.isEmpty {
            items.append(URLQueryItem(name: "locationId", value: loc))
        }
        items.append(URLQueryItem(name: "waitListMode", value: "False"))
        components.queryItems = items
        return components.url?.absoluteString
    }
}

struct ActiveRun: Codable, Equatable {
    var plan: Plan
    var mode: String
    var startedAt: Int64
    var stage: String = "detail"
    var registerClicked: Bool = false
    var watchdogReloaded: Bool = false
    var prepareReloaded: Bool = false
    var directJumped: Bool = false
    var resumedToParticipants: Bool = false
    var loginBounceUsed: Bool = false
    var watchUntilMs: Int64 = 0
    var watchCheckCount: Int = 0
    var lastWatchCheckMs: Int64 = 0
}

struct SavedUser: Codable, Identifiable, Equatable {
    var id: String { email }
    var email: String
    var password: String
}

struct DetailInfo: Codable {
    var activityName: String?
    var classId: String?
    var occurrenceDate: String?
    var widgetId: String?
    var locationId: String?
    var detailUrl: String?
    var startMs: Int64?
    var spotsLeft: Int?
    var regStartMs: Int64?
    var regEndMs: Int64?
    var regStartRaw: String?
    var regEndRaw: String?
    var regMembersMs: Int64?
    var regResidentsMs: Int64?
    var regPublicMs: Int64?
    var regMembersRaw: String?
    var regResidentsRaw: String?
    var regPublicRaw: String?
    var hasRegister: Bool?
    var isFull: Bool?
    var inPersonOnly: Bool?

    func nextUpcomingRegOpenMs(nowMs: Int64) -> Int64? {
        let candidates = [regResidentsMs, regMembersMs, regPublicMs, regStartMs]
        for c in candidates {
            if let val = c, val > nowMs { return val }
        }
        return nil
    }

    func defaultRunAtMs(nowMs: Int64) -> Int64 {
        if let next = nextUpcomingRegOpenMs(nowMs: nowMs) {
            return next
        }
        if let start = startMs {
            let t = start - 21 * 60 * 60 * 1000
            return t > nowMs ? t : nowMs + 60 * 1000
        }
        return nowMs + 60 * 1000
    }
}
