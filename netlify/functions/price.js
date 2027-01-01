const API_KEY = (() => {
  let key = String(
    process.env.AT_ORIGIN_API_KEY || ""
  ).trim();

  if (/%[0-9a-f]{2}/i.test(key)) {
    try {
      key = decodeURIComponent(key);
    } catch {}
  }

  return key;
})();

const API_ROOT = "https://apis.data.go.kr/B552845";

const CITIES = ["전주", "익산", "군산"];
const SIZES = ["6kg", "8kg"];
const GRADES = ["특", "상"];

const LOOKBACK_DAYS = 7;
const PAGE_SIZE = 1000;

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
  const seen = new WeakSet();

  function walk(obj) {
    if (!obj || typeof obj !== "object") return;
    if (seen.has(obj)) return;

    seen.add(obj);

    if (Array.isArray(obj)) {
      obj.forEach(walk);
      return;
    }

    if (predicate(obj)) {
      result.push(obj);
      return;
    }

    Object.values(obj).forEach(walk);
  }

  walk(data);

  return result;
}

function numberValue(value) {
  const n = Number(
    String(value ?? "").replace(/,/g, "")
  );

  return Number.isFinite(n) ? n : 0;
}

function emptySizes() {
  return {
    "6kg": {
      "특": null,
      "상": null
    },
    "8kg": {
      "특": null,
      "상": null
    }
  };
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
    throw new Error(
      `HTTP ${response.status}: ${
        errorMessage(data, text) || text.slice(0, 250)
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
        numOfRows: PAGE_SIZE,

        "cond[trd_clcln_ymd::EQ]": date,
        "cond[whsl_mrkt_cd::EQ]": marketCode
      }
    );

    const rows = extractRows(data, row =>
      row.whsl_mrkt_cd != null &&
      (
        row.scsbd_prc != null ||
        row.totprc != null
      )
    );

    allRows.push(...rows);

    if (rows.length < PAGE_SIZE) break;
  }

  return allRows;
}

function isZucchini(row) {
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

  const tradeType = String(
    row.trd_se || row["매매구분"] || ""
  );

  return (
    names.includes("애호박") &&
    (!tradeType || tradeType.includes("경매"))
  );
}

function getSize(row) {
  const unit = String(
    row.unit_nm || row["단위명"] || ""
  ).toLowerCase();

  if (
    unit &&
    !unit.includes("kg") &&
    !unit.includes("킬로그램")
  ) {
    return null;
  }

  const qty = numberValue(
    row.unit_qty ?? row["단위물량"]
  );

  if (Math.abs(qty - 6) < 0.01) return "6kg";
  if (Math.abs(qty - 8) < 0.01) return "8kg";

  const text = [
    row.pkg_nm,
    row["포장명"],
    row.sz_nm,
    row["크기명"]
  ].join(" ");

  const match = text.match(
    /(?:^|\D)(6|8)\s*kg/i
  );

  return match ? `${match[1]}kg` : null;
}

function getGrade(row) {
  const grade = String(
    row.grd_nm || row["등급명"] || ""
  ).replace(/\s/g, "");

  if (grade.includes("특")) return "특";
  if (grade.includes("상")) return "상";

  return null;
}

function getPrice(row) {
  const price = numberValue(
    row.scsbd_prc ?? row["낙찰가"]
  );

  if (price > 0) return price;

  const total = numberValue(
    row.totprc ?? row["총가격"]
  );

  const qty = numberValue(
    row.qty ?? row["물량"]
  );

  return total > 0 && qty > 0
    ? total / qty
    : 0;
}

function makeStats(rows, date) {
  const valid = rows
    .map(row => ({
      price: getPrice(row),
      qty: numberValue(row.qty ?? row["물량"])
    }))
    .filter(item => item.price > 0);

  if (!valid.length) return null;

  const totalWeight = valid.reduce(
    (sum, item) => sum + (item.qty > 0 ? item.qty : 1),
    0
  );

  const weightedSum = valid.reduce(
    (sum, item) =>
      sum + item.price * (item.qty > 0 ? item.qty : 1),
    0
  );

  const prices = valid.map(item => item.price);

  return {
    date,
    count: valid.length,

    avg: Math.round(
      weightedSum / totalWeight
    ),

    max: Math.max(...prices),
    min: Math.min(...prices),

    volume: valid.reduce(
      (sum, item) => sum + item.qty,
      0
    )
  };
}

async function getCitySummary(city, markets) {
  const cityMarkets = markets.filter(m =>
    String(m.whsl_mrkt_nm).includes(city)
  );

  const sizes = emptySizes();

  if (!cityMarkets.length) {
    return {
      city,
      date: null,
      count: 0,
      sizes,
      note: "등록된 시장 없음"
    };
  }

  let successfulDays = 0;
  let lastError = null;

  for (let offset = 0; offset < LOOKBACK_DAYS; offset++) {
    const date = koreaDate(offset);

    const results = await Promise.allSettled(
      cityMarkets.map(m =>
        getTrades(date, m.whsl_mrkt_cd)
      )
    );

    const successful = results.filter(
      r => r.status === "fulfilled"
    );

    if (!successful.length) {
      const failed = results.find(
        r => r.status === "rejected"
      );

      lastError = failed?.reason;
      continue;
    }

    successfulDays++;

    const rows = successful.flatMap(
      r => r.value
    );

    const products = rows.filter(isZucchini);

    for (const size of SIZES) {
      for (const grade of GRADES) {
        if (sizes[size][grade]) continue;

        const group = products.filter(row =>
          getSize(row) === size &&
          getGrade(row) === grade
        );

        if (group.length) {
          sizes[size][grade] = makeStats(
            group,
            date
          );
        }
      }
    }

    const complete = SIZES.every(size =>
      GRADES.every(grade =>
        Boolean(sizes[size][grade])
      )
    );

    if (complete) break;
  }

  if (successfulDays === 0 && lastError) {
    throw lastError;
  }

  const stats = SIZES.flatMap(size =>
    GRADES.map(grade => sizes[size][grade])
  ).filter(Boolean);

  const dates = stats.map(item => item.date).sort();

  return {
    city,

    date: dates.length
      ? dates[dates.length - 1]
      : null,

    count: stats.reduce(
      (sum, item) => sum + item.count,
      0
    ),

    sizes,

    note: !stats.length
      ? "최근 7일 거래 없음"
      : stats.length < 4
        ? "일부 규격·등급 거래 없음"
        : ""
  };
}

exports.handler = async function () {
  try {
    const markets = await getMarkets();

    const summary = await Promise.all(
      CITIES.map(async city => {
        try {
          return await getCitySummary(
            city,
            markets
          );
        } catch (error) {
          return {
            city,
            date: null,
            count: 0,
            sizes: emptySizes(),
            note: `조회 오류: ${error.message}`
          };
        }
      })
    );

    const dates = summary
      .map(item => item.date)
      .filter(Boolean)
      .sort();

    const latestDate = dates.length
      ? dates[dates.length - 1]
      : null;

    return {
      statusCode: 200,

      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=60"
      },

      body: JSON.stringify({
        ok: true,

        date: latestDate
          ? latestDate.replace(/-/g, "")
          : "",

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
