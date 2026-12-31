const API_KEY = (() => {
  let key = String(
    process.env.AT_ORIGIN_API_KEY || ""
  ).trim();

  // 인코딩된 인증키도 처리
  if (/%[0-9a-f]{2}/i.test(key)) {
    try {
      key = decodeURIComponent(key);
    } catch {}
  }

  return key;
})();

const API_ROOT = "https://apis.data.go.kr/B552845";

const CITIES = ["전주", "익산", "군산"];

function koreaDate(offset = 0) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const v = {};
  parts.forEach(p => v[p.type] = p.value);

  const base = new Date(Date.UTC(
    Number(v.year),
    Number(v.month) - 1,
    Number(v.day) - offset
  ));

  return base.toISOString().slice(0, 10);
}

function extractRows(data, predicate) {
  const result = [];
  const seen = new Set();

  function walk(obj) {
    if (!obj || typeof obj !== "object") return;

    if (Array.isArray(obj)) {
      obj.forEach(walk);
      return;
    }

    if (predicate(obj)) {
      if (!seen.has(obj)) {
        seen.add(obj);
        result.push(obj);
      }
      return;
    }

    Object.values(obj).forEach(walk);
  }

  walk(data);
  return result;
}

function xmlTag(text, tag) {
  const match = text.match(
    new RegExp(
      `<${tag}[^>]*>([\\s\\S]*?)</${tag}>`,
      "i"
    )
  );

  return match
    ? match[1].replace(/<[^>]*>/g, "").trim()
    : "";
}

function errorMessage(data, text) {
  const header =
    data?.response?.header ||
    data?.header ||
    {};

  const code =
    header.resultCode ||
    xmlTag(text, "returnReasonCode") ||
    xmlTag(text, "resultCode");

  const message =
    header.resultMsg ||
    xmlTag(text, "returnAuthMsg") ||
    xmlTag(text, "errMsg") ||
    xmlTag(text, "resultMsg");

  return [code, message].filter(Boolean).join(" / ");
}

async function requestAPI(path, params = {}) {
  if (!API_KEY) {
    throw new Error(
      "AT_ORIGIN_API_KEY 환경변수가 없습니다."
    );
  }

  const url = new URL(`${API_ROOT}/${path}`);

  url.searchParams.set("serviceKey", API_KEY);
  url.searchParams.set("returnType", "json");

  Object.entries(params).forEach(([key, value]) => {
    url.searchParams.set(key, String(value));
  });

  const response = await fetch(url.toString());

  const text = await response.text();

  let data = null;

  try {
    data = JSON.parse(text);
  } catch {}

  if (!response.ok) {
    const detail = errorMessage(data, text);

    throw new Error(
      `HTTP ${response.status}: ${
        detail || text.slice(0, 250)
      }`
    );
  }

  if (!data) {
    throw new Error(
      "JSON 응답 오류: " + text.slice(0, 200)
    );
  }

  const header = data?.response?.header;

  if (
    header?.resultCode &&
    !["00", "0", "0000"].includes(
      String(header.resultCode)
    )
  ) {
    throw new Error(
      `API ${header.resultCode}: ${header.resultMsg || ""}`
    );
  }

  return data;
}

async function getMarkets() {
  const data = await requestAPI(
    "katCode/wholesaleMarkets",
    {
      pageNo: 1,
      numOfRows: 100
    }
  );

  const rows = extractRows(data, row =>
    row.whsl_mrkt_cd != null &&
    row.whsl_mrkt_nm != null
  );

  if (!rows.length) {
    throw new Error(
      "도매시장 코드 조회 결과가 없습니다."
    );
  }

  return rows;
}

async function getTrades(date, marketCode) {
  const allRows = [];

  for (let page = 1; page <= 10; page++) {
    const data = await requestAPI(
      "katOrigin/trades",
      {
        pageNo: page,
        numOfRows: 1000,

        "cond[trd_clcln_ymd::EQ]": date,

        "cond[whsl_mrkt_cd::EQ]": marketCode
      }
    );

    const rows = extractRows(data, row =>
      row.whsl_mrkt_cd != null &&
      row.scsbd_prc != null
    );

    allRows.push(...rows);

    if (rows.length < 1000) break;
  }

  return allRows;
}

function numberValue(value) {
  const n = Number(
    String(value ?? "").replace(/,/g, "")
  );

  return Number.isFinite(n) ? n : 0;
}

function makeSummary(city, rows) {
  const filtered = rows.filter(row => {
    const names = [
      row.gds_lclsf_nm,
      row.gds_mclsf_nm,
      row.gds_sclsf_nm,
      row.corp_gds_item_nm,
      row.corp_gds_vrty_nm,
      row["상품대분류명"],
      row["상품중분류명"],
      row["상품소분류명"],
      row["법인상품품목명"],
      row["법인상품품종명"]
    ]
      .filter(Boolean)
      .join(" ");

    const unit = String(
      row.unit_nm || row["단위명"] || ""
    ).toLowerCase();

    const tradeType = String(
      row.trd_se || row["매매구분"] || ""
    );

    return (
      names.includes("애호박") &&
      (!unit || unit === "kg" || unit === "킬로그램") &&
      (!tradeType || tradeType.includes("경매"))
    );
  });

  const prices = filtered
    .map(row =>
      numberValue(
        row.scsbd_prc ?? row["낙찰가"]
      )
    )
    .filter(price => price > 0);

  if (!prices.length) {
    return {
      city,
      count: 0,
      avg: null,
      max: null,
      min: null,
      volume: 0
    };
  }

  const avg = Math.round(
    prices.reduce((a, b) => a + b, 0) /
    prices.length
  );

  const volume = filtered.reduce(
    (sum, row) =>
      sum + numberValue(row.qty ?? row["물량"]),
    0
  );

  return {
    city,
    count: prices.length,
    avg,
    max: Math.max(...prices),
    min: Math.min(...prices),
    volume
  };
}

async function getCitySummary(city, markets, date) {
  const cityMarkets = markets.filter(m =>
    String(m.whsl_mrkt_nm).includes(city)
  );

  if (!cityMarkets.length) {
    return {
      city,
      count: 0,
      avg: null,
      max: null,
      min: null,
      volume: 0,
      note: "등록된 시장 없음"
    };
  }

  const rows = [];

  for (const market of cityMarkets) {
    const trades = await getTrades(
      date,
      market.whsl_mrkt_cd
    );

    rows.push(...trades);
  }

  return makeSummary(city, rows);
}

exports.handler = async function () {
  try {
    const markets = await getMarkets();

    let finalSummary = [];
    let finalDate = koreaDate();

    // 오늘부터 최근 3일간 확인
    for (let i = 0; i < 3; i++) {
      const date = koreaDate(i);

      const summary = [];

      for (const city of CITIES) {
        const item = await getCitySummary(
          city,
          markets,
          date
        );

        summary.push(item);
      }

      finalSummary = summary;
      finalDate = date;

      if (summary.some(item => item.count > 0)) {
        break;
      }
    }

    return {
      statusCode: 200,

      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=60"
      },

            body: JSON.stringify({
        ok: true,
        date: finalDate.replace(/-/g, ""),
        updatedAt: new Date().toISOString(),
        summary: finalSummary
      })
    };

  } catch (error) {
    return {
      statusCode: 502,
      headers: {
        "Content-Type": "application/json; charset=utf-8"
      },
      body: JSON.stringify({
        ok: false,
        error: error.message
      })
    };
  }
};
