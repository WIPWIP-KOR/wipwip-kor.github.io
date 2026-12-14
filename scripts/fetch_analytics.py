#!/usr/bin/env python3
"""서치콘솔·GA4 데이터를 받아 analytics-data 브랜치에 쌓는다.

.github/workflows/analytics.yml 이 하루 한 번 부른다. 사용법:

    GSC_SA_KEY='<서비스 계정 JSON>' python3 scripts/fetch_analytics.py <출력 폴더>

환경 변수
  GSC_SA_KEY        서비스 계정 키 JSON 전체 (GitHub Secret)
  GSC_OAUTH_CLIENT_ID / GSC_OAUTH_CLIENT_SECRET / GSC_OAUTH_REFRESH_TOKEN
                    서비스 계정 대신 운영자 본인 계정으로 읽을 때 (GitHub Secret 세 개).
                    둘 다 있으면 서비스 계정을 쓴다. 둘 다 없으면 아무것도 하지 않는다
  GSC_SITE_URL      서치콘솔 속성. 비우면 서비스 계정이 볼 수 있는 속성 중
                    wipwip-kor.github.io 를 찾아 쓴다
  GA4_PROPERTY_ID   GA4 속성 ID(숫자). 비우면 서비스 계정이 볼 수 있는 속성이
                    하나일 때 그것을 쓴다
  BACKFILL_DAYS     파일이 없는 날짜를 며칠 전까지 거슬러 채울지 (기본 90)

출력 (모두 덮어쓰기 가능, 같은 날짜를 다시 받으면 최신 값으로 바뀐다)
  gsc/YYYY-MM-DD.json   그날 페이지별·페이지+검색어별 노출·클릭·CTR·순위
  gsc/sitemaps.json     사이트맵 제출·처리 상태
  ga4/YYYY-MM-DD.json   그날 페이지별 조회수·사용자·세션, 이벤트, 유입 채널
  summary.md            최근 28일 요약 (사람이 읽는 용도)
  status.json           마지막 실행 결과와 오류

키 값은 어떤 파일에도, 어떤 로그에도 쓰지 않는다.
"""
import datetime as dt
import json
import os
import sys
import time
from pathlib import Path
from urllib.parse import quote

SITE_HINT = "wipwip-kor.github.io"
MEASUREMENT_ID = "G-RW5RD2TG34"  # hugo.toml 의 GA4 측정 ID
SCOPES = [
    "https://www.googleapis.com/auth/webmasters.readonly",
    "https://www.googleapis.com/auth/analytics.readonly",
]
GSC = "https://www.googleapis.com/webmasters/v3"
GSC_SEARCH = "https://searchconsole.googleapis.com/webmasters/v3"
GA_DATA = "https://analyticsdata.googleapis.com/v1beta"
GA_ADMIN = "https://analyticsadmin.googleapis.com/v1beta"

# 서치콘솔은 2~3일 늦게 확정된다. 최근 며칠은 매번 다시 받아 덮어쓴다
REFRESH_DAYS = 5


class ApiError(Exception):
    pass


def make_session(key_json):
    """서비스 계정 키로 인증."""
    from google.oauth2 import service_account
    from google.auth.transport.requests import AuthorizedSession

    info = json.loads(key_json)
    creds = service_account.Credentials.from_service_account_info(info, scopes=SCOPES)
    return AuthorizedSession(creds), info.get("client_email", "")


def make_oauth_session(client_id, client_secret, refresh_token):
    """운영자 본인 구글 계정의 리프레시 토큰으로 인증 (서비스 계정을 쓸 수 없을 때의 대안).

    토큰은 읽기 전용 범위(SCOPES)로 발급받는다. OAuth 동의 화면이 '테스트' 상태면
    토큰이 7일 뒤 만료되므로 '프로덕션'으로 게시해 둬야 한다.
    """
    from google.oauth2.credentials import Credentials
    from google.auth.transport.requests import AuthorizedSession, Request

    creds = Credentials(token=None, refresh_token=refresh_token, client_id=client_id,
                        client_secret=client_secret, token_uri="https://oauth2.googleapis.com/token",
                        scopes=SCOPES)
    creds.refresh(Request())
    return AuthorizedSession(creds), "oauth-refresh-token"


def call(session, method, url, body=None):
    for attempt in range(3):
        r = session.request(method, url, json=body, timeout=60)
        if r.status_code in (429, 500, 503) and attempt < 2:
            time.sleep(5 * (attempt + 1))
            continue
        if r.status_code >= 400:
            try:
                msg = r.json().get("error", {}).get("message", "")
            except ValueError:
                msg = r.text[:300]
            raise ApiError(f"{r.status_code} {msg}".strip())
        return r.json() if r.content else {}
    raise ApiError("재시도 후에도 실패")


def dates_to_fetch(folder, today, lag, backfill):
    """오늘-lag 부터 거슬러 backfill 일. 최근 REFRESH_DAYS 일은 항상, 나머지는 파일이 없을 때만."""
    out = []
    for i in range(backfill):
        d = today - dt.timedelta(days=lag + i)
        if i < REFRESH_DAYS or not (folder / f"{d.isoformat()}.json").exists():
            out.append(d)
    return out


# ---------------------------------------------------------------- 서치콘솔

def resolve_gsc_site(session, wanted):
    if wanted:
        return wanted
    sites = call(session, "GET", f"{GSC}/sites").get("siteEntry", [])
    usable = [s["siteUrl"] for s in sites
              if SITE_HINT in s.get("siteUrl", "") and s.get("permissionLevel") != "siteUnverifiedUser"]
    if not usable:
        seen = ", ".join(s.get("siteUrl", "?") for s in sites) or "없음"
        raise ApiError(f"서비스 계정이 볼 수 있는 {SITE_HINT} 속성이 없다 (보이는 속성: {seen}). "
                       "서치콘솔 설정 → 사용자 및 권한에 서비스 계정 이메일을 추가했는지 확인")
    return sorted(usable)[0]


def gsc_query(session, site, day, dims):
    rows, start = [], 0
    while True:
        body = {"startDate": day, "endDate": day, "dimensions": dims,
                "rowLimit": 25000, "startRow": start, "type": "web"}
        res = call(session, "POST", f"{GSC_SEARCH}/sites/{quote(site, safe='')}/searchAnalytics/query", body)
        got = res.get("rows", [])
        for r in got:
            row = dict(zip(dims, r.get("keys", [])))
            row.update(clicks=r.get("clicks", 0), impressions=r.get("impressions", 0),
                       ctr=round(r.get("ctr", 0), 4), position=round(r.get("position", 0), 2))
            rows.append(row)
        if len(got) < 25000:
            return rows
        start += 25000


def collect_gsc(session, site_wanted, out, today, backfill, status):
    folder = out / "gsc"
    folder.mkdir(parents=True, exist_ok=True)
    site = resolve_gsc_site(session, site_wanted)
    status["gsc"]["site"] = site
    done = 0
    for d in dates_to_fetch(folder, today, 2, backfill):
        day = d.isoformat()
        data = {
            "date": day,
            "site": site,
            "by_page": gsc_query(session, site, day, ["page"]),
            "by_page_query": gsc_query(session, site, day, ["page", "query"]),
        }
        (folder / f"{day}.json").write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        done += 1
    status["gsc"]["days_written"] = done

    sm = call(session, "GET", f"{GSC}/sites/{quote(site, safe='')}/sitemaps").get("sitemap", [])
    (folder / "sitemaps.json").write_text(json.dumps(
        {"fetched_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"), "site": site, "sitemaps": sm},
        ensure_ascii=False, indent=1), encoding="utf-8")


# ---------------------------------------------------------------- GA4

def resolve_ga4_property(session, wanted):
    if wanted:
        return wanted.replace("properties/", "")
    props = []
    for acc in call(session, "GET", f"{GA_ADMIN}/accountSummaries?pageSize=200").get("accountSummaries", []):
        for p in acc.get("propertySummaries", []):
            props.append((p.get("property", ""), p.get("displayName", "")))
    if len(props) == 1:
        return props[0][0].replace("properties/", "")
    if not props:
        raise ApiError("이 계정이 볼 수 있는 GA4 속성이 없다. 서비스 계정이면 GA4 관리 → 속성 액세스 관리에 그 이메일을 추가했는지 확인")
    # 여러 개면 웹 스트림 주소나 측정 ID로 이 사이트의 속성을 찾는다
    for prop, _ in props:
        try:
            streams = call(session, "GET", f"{GA_ADMIN}/{prop}/dataStreams?pageSize=50").get("dataStreams", [])
        except ApiError:
            continue
        for st in streams:
            web = st.get("webStreamData", {})
            if SITE_HINT in web.get("defaultUri", "") or web.get("measurementId") == MEASUREMENT_ID:
                return prop.replace("properties/", "")
    names = ", ".join(f"{n}({p})" for p, n in props)
    raise ApiError(f"GA4 속성이 여러 개라 고를 수 없다: {names}. 저장소 변수 GA4_PROPERTY_ID 에 숫자 ID를 넣어 줘")


def ga4_report(session, prop, day, dims, metrics, limit=10000):
    body = {"dateRanges": [{"startDate": day, "endDate": day}],
            "dimensions": [{"name": x} for x in dims],
            "metrics": [{"name": x} for x in metrics],
            "limit": limit}
    res = call(session, "POST", f"{GA_DATA}/properties/{prop}:runReport", body)
    rows = []
    for r in res.get("rows", []):
        row = {k: v.get("value") for k, v in zip(dims, r.get("dimensionValues", []))}
        for k, v in zip(metrics, r.get("metricValues", [])):
            val = v.get("value", "0")
            row[k] = float(val) if "." in val else int(val)
        rows.append(row)
    return rows


def collect_ga4(session, prop_wanted, out, today, backfill, status):
    folder = out / "ga4"
    folder.mkdir(parents=True, exist_ok=True)
    prop = resolve_ga4_property(session, prop_wanted)
    status["ga4"]["property"] = prop
    done = 0
    for d in dates_to_fetch(folder, today, 1, backfill):
        day = d.isoformat()
        data = {
            "date": day,
            "property": prop,
            "by_page": ga4_report(session, prop, day, ["pagePath"],
                                  ["screenPageViews", "activeUsers", "sessions", "userEngagementDuration"]),
            "events": ga4_report(session, prop, day, ["eventName", "pagePath"], ["eventCount"]),
            "channels": ga4_report(session, prop, day, ["sessionDefaultChannelGroup"], ["sessions", "activeUsers"]),
        }
        (folder / f"{day}.json").write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
        done += 1
    status["ga4"]["days_written"] = done


# ---------------------------------------------------------------- 요약

def load_days(folder, n):
    files = sorted(folder.glob("????-??-??.json"))[-n:]
    return [json.loads(f.read_text(encoding="utf-8")) for f in files]


def summarize(out):
    lines = ["# 최근 28일 요약", "",
             f"생성: {dt.datetime.now(dt.timezone.utc).isoformat(timespec='minutes')} (UTC)", ""]
    gsc = load_days(out / "gsc", 28)
    if gsc:
        lines += [f"## 서치콘솔 ({gsc[0]['date']} ~ {gsc[-1]['date']}, {len(gsc)}일)", ""]
        tot_c = sum(r["clicks"] for d in gsc for r in d["by_page"])
        tot_i = sum(r["impressions"] for d in gsc for r in d["by_page"])
        lines += [f"- 클릭 {tot_c} / 노출 {tot_i}", ""]
        agg = {}
        for d in gsc:
            for r in d["by_page_query"]:
                a = agg.setdefault(r["query"], [0, 0, 0.0])
                a[0] += r["clicks"]; a[1] += r["impressions"]; a[2] += r["position"] * r["impressions"]
        lines += ["### 검색어 (노출순 30개)", "", "| 검색어 | 노출 | 클릭 | 평균 순위 |", "| --- | --- | --- | --- |"]
        for q, (c, i, p) in sorted(agg.items(), key=lambda x: -x[1][1])[:30]:
            lines.append(f"| {q} | {i} | {c} | {p / i:.1f} |" if i else f"| {q} | 0 | {c} | - |")
        pages = {}
        for d in gsc:
            for r in d["by_page"]:
                a = pages.setdefault(r["page"], [0, 0, 0.0])
                a[0] += r["clicks"]; a[1] += r["impressions"]; a[2] += r["position"] * r["impressions"]
        lines += ["", "### 페이지 (노출순 30개)", "", "| 페이지 | 노출 | 클릭 | 평균 순위 |", "| --- | --- | --- | --- |"]
        for pg, (c, i, p) in sorted(pages.items(), key=lambda x: -x[1][1])[:30]:
            lines.append(f"| {pg} | {i} | {c} | {p / i:.1f} |" if i else f"| {pg} | 0 | {c} | - |")
        lines.append("")
    sm_file = out / "gsc" / "sitemaps.json"
    if sm_file.exists():
        sm = json.loads(sm_file.read_text(encoding="utf-8"))
        lines += ["### 사이트맵", ""]
        for s in sm.get("sitemaps", []) or [{"path": "(제출된 사이트맵 없음)"}]:
            lines.append(f"- {s.get('path')} — 마지막 처리 {s.get('lastDownloaded', '-')}, "
                         f"대기 {s.get('isPending', '-')}, 오류 {s.get('errors', '-')}, 경고 {s.get('warnings', '-')}")
        lines.append("")
    ga = load_days(out / "ga4", 28)
    if ga:
        lines += [f"## GA4 ({ga[0]['date']} ~ {ga[-1]['date']}, {len(ga)}일)", ""]
        views = {}
        for d in ga:
            for r in d["by_page"]:
                a = views.setdefault(r["pagePath"], [0, 0])
                a[0] += r["screenPageViews"]; a[1] += r["activeUsers"]
        lines += [f"- 조회수 {sum(v[0] for v in views.values())}", "",
                  "| 페이지 | 조회수 | 사용자(일별 합) |", "| --- | --- | --- |"]
        for pg, (v, u) in sorted(views.items(), key=lambda x: -x[1][0])[:30]:
            lines.append(f"| {pg} | {v} | {u} |")
        ch = {}
        for d in ga:
            for r in d["channels"]:
                ch[r["sessionDefaultChannelGroup"]] = ch.get(r["sessionDefaultChannelGroup"], 0) + r["sessions"]
        lines += ["", "### 유입 채널 (세션)", ""] + [f"- {k}: {v}" for k, v in sorted(ch.items(), key=lambda x: -x[1])]
        lines.append("")
    (out / "summary.md").write_text("\n".join(lines), encoding="utf-8")


def main():
    if len(sys.argv) != 2:
        print(__doc__)
        return 2
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    key = os.environ.get("GSC_SA_KEY", "").strip()
    oauth = [os.environ.get(n, "").strip() for n in
             ("GSC_OAUTH_CLIENT_ID", "GSC_OAUTH_CLIENT_SECRET", "GSC_OAUTH_REFRESH_TOKEN")]
    if not key and not all(oauth):
        print("GSC_SA_KEY 도, GSC_OAUTH_* 세 값도 없어 건너뛴다")
        return 0
    backfill = int(os.environ.get("BACKFILL_DAYS") or 90)
    today = dt.date.today()
    status = {"ran_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
              "gsc": {"ok": False}, "ga4": {"ok": False}}
    try:
        if key:
            session, email = make_session(key)
            status["auth"] = "service_account"
            status["service_account"] = email
        else:
            session, _ = make_oauth_session(*oauth)
            status["auth"] = "oauth"
    except Exception as e:  # 키 내용은 절대 싣지 않는다
        status["error"] = f"키를 읽지 못했다: {type(e).__name__}"
        if type(e).__name__ == "RefreshError":
            # 구글 토큰 서버의 오류 문구(예: invalid_grant 만료)만 싣는다. 토큰 값은 들어 있지 않다
            status["error"] = f"리프레시 토큰으로 인증 실패: {str(e)[:200]}"
        (out / "status.json").write_text(json.dumps(status, ensure_ascii=False, indent=1), encoding="utf-8")
        print(status["error"])
        return 1

    for name, fn, wanted in (("gsc", collect_gsc, os.environ.get("GSC_SITE_URL", "").strip()),
                             ("ga4", collect_ga4, os.environ.get("GA4_PROPERTY_ID", "").strip())):
        try:
            fn(session, wanted, out, today, backfill, status)
            status[name]["ok"] = True
        except ApiError as e:
            status[name]["error"] = str(e)
        except Exception as e:
            status[name]["error"] = f"{type(e).__name__}: {e}"[:500]
        print(name, json.dumps(status[name], ensure_ascii=False))

    summarize(out)
    (out / "status.json").write_text(json.dumps(status, ensure_ascii=False, indent=1), encoding="utf-8")
    # 둘 다 실패면 실행을 빨간색으로 표시해 눈에 띄게 한다. 하나라도 되면 성공으로 둔다
    return 0 if (status["gsc"]["ok"] or status["ga4"]["ok"]) else 1


if __name__ == "__main__":
    sys.exit(main())
