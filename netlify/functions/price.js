const API_KEY = process.env.AT_ORIGIN_API_KEY;

const API_ROOT = "https://apis.data.go.kr/B552845";

const TARGET_CITIES = ["전주", "익산", "군산"];

function getKoreaDate() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const v = {};
  parts.forEach(p => v[p.type] = p.value);

  return `${v.year}-${v.month}-${v.day}`;
}

function findRows(data, predicate) {
  const result = [];

  function walk(obj) {
    if (!obj || typeof obj !== "object") return;

    if (Array.isArray(obj)) {
      obj.forEach(walk);
      return;
    }

    if (predicate(obj)) result.push(obj);

    Object.values(obj).forEach(walk);
  }

  walk(data);
  return result;
}

async function requestAPI(path, params) {
  const url = new URL(`${API_ROOT}/${path}`);

  url.searchParams.set("serviceKey", API_KEY);
  url.searchParams.set("returnType", "json");

  Object.entries(params).forEach(([key, value]) => {
    url.searchParams.set(key, String(value));
  });

  const response = await fetch(url.toString());
  const text = await response.text();

  let data;

  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(
      `API가 JSON이 아닌 응답을 반환했습니다. HTTP ${response.status}`
    );
  }

  if (!response.ok) {
    throw new Error(`API HTTP 오류: ${response.status}`);
  }

  const header = data?.response?.header;

  if (
    header?.resultCode &&
    !["00", "0"].includes(String(header.resultCode))
  ) {
    throw new Error(
      `API 오류 ${header.resultCode}: ${header.resultMsg || ""}`
    );
  }

  return data;
}

async function getMarkets() {
  const data = await requestAPI("katCode/wholesaleMarkets", {
    pageNo: 1,
    numOfRows: 100
  });

  const rows = findRows(data, row =>
    row.whsl_mrkt_cd != null &&
    row.whsl_mrkt_nm != null
  );

  if (!rows.length) {
    throw new Error("도매시장 코드 조회 결과가 없습니다.");
  }

  return rows;
}

async function getTrades(date, marketCode) {
  const allRows = [];

  for (let page = 1; page <= 10; page++) {
    const data = await requestAPI("katOrigin/trades", {
      pageNo: page,
      numOfRows: 1000,
      "cond[trd_clcln_ymd::EQ]": date,
      "cond[whsl_mrkt_cd::EQ]": marketCode
    });

    const rows = findRows(data, row =>
      row.whsl_mrkt_cd != null &&
      row.scsbd_prc != null &&
      (
        row.gds_sclsf_nm != null ||
        row.gds_mclsf_nm != null ||
        row.corp_gds_item_nm != null
      )
    );

    allRows.push(...rows);

    if (rows.length < 1000) break;
  }

  return allRows;
}

function makeSummary(city, rows) {
  const filtered = rows.filter(row => {
    const name = [
      row.gds_lclsf_nm,
      row.gds_mclsf_nm,
      row.gds_sclsf_nm,
      row.corp_gds_item_nm,
      row.corp_gds_vrty_nm
    ].join(" ");

    const unit = String(row.unit_nm || "").toLowerCase();

    return name.includes("애호박") &&
      (!unit || unit === "kg");
  });

  const prices = filtered
    .map(row => Number(row.scsbd_prc))
    .filter(price => Number.isFinite(price) && price > 0);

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
    prices.reduce((a, b) => a + b, 0) / prices.length
  );

  const volume = filtered.reduce(
    (sum, row) => sum + (Number(row.qty) || 0),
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

exports.handler = async function () {
  if (!API_KEY) {
    return {
      statusCode: 500,
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        ok: false,
        error: "AT_ORIGIN_API_KEY 환경변수가 없습니다."
      })
    };
  }

  try {
    const date = getKoreaDate();
    const markets = await getMarkets();
    const summary = [];

    for (const city of TARGET_CITIES) {
      const cityMarkets = markets.filter(m =>
        String(m.whsl_mrkt_nm || "").includes(city)
      );

      if (!cityMarkets.length) {
        summary.push({
          city,
          count: 0,
          avg: null,
          max: null,
          min: null,
          volume: 0,
          note: "등록된 도매시장 없음"
        });
        continue;
      }

      const marketRows = [];

      for (const market of cityMarkets) {
        const rows = await getTrades(date, market.whsl_mrkt_cd);
        marketRows.push(...rows);
      }

      summary.push(makeSummary(city, marketRows));
    }

    return {
      statusCode: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=60"
      },
      body: JSON.stringify({
        ok: true,
        date: date.replace(/-/g, ""),
        updatedAt: new Date().toISOString(),
        summary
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
