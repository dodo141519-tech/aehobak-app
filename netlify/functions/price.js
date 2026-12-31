const TARGET_MARKETS = ["전주", "익산", "군산"];

exports.handler = async (event) => {
  const apiKey = process.env.AT_API_KEY;

  if (!apiKey) {
    return {
      statusCode: 500,
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        ok: false,
        error: "AT_API_KEY is not configured in Netlify environment variables.",
      }),
    };
  }

  const params = event.queryStringParameters || {};
  const requestedDate = params.date || new Date().toISOString().slice(0, 10).replace(/-/g, "");

  try {
    const endpoint = new URL("https://www.kamis.or.kr/service/price/xml.do");
    endpoint.searchParams.set("action", "dailySalesList");
    endpoint.searchParams.set("p_cert_key", apiKey);
    endpoint.searchParams.set("p_itemcategorycode", "200");
    endpoint.searchParams.set("p_returntype", "json");
    endpoint.searchParams.set("p_regday", requestedDate);

    const response = await fetch(endpoint.toString());
    if (!response.ok) {
      return {
        statusCode: response.status,
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          ok: false,
          error: `Upstream API error: ${response.status}`,
        }),
      };
    }

    const raw = await response.json();
    const items = Array.isArray(raw?.data?.item) ? raw.data.item : [];

    const filtered = items.filter((row) => {
      const name = String(row?.itemname || "");
      const market = String(row?.marketname || "");
      return name.includes("애호박") && TARGET_MARKETS.some((city) => market.includes(city));
    });

    return {
      statusCode: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      },
      body: JSON.stringify({
        ok: true,
        date: requestedDate,
        markets: TARGET_MARKETS,
        count: filtered.length,
        items: filtered,
      }),
    };
  } catch (err) {
    return {
      statusCode: 500,
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : "Unexpected function error",
      }),
    };
  }
};
