// Netlify Function: live Rossko v2.1 price & stock search (zero external deps)
// Env vars on Netlify: ROSSKO_KEY1, ROSSKO_KEY2, MARKUP_SITE (default 1.25)

function extractTag(xml, tag) {
  const m = xml.match(new RegExp(`<(?:[a-zA-Z0-9_]+:)?${tag}[^>]*>([\\s\\S]*?)<\\/(?:[a-zA-Z0-9_]+:)?${tag}>`, "i"));
  return m ? m[1].trim() : "";
}

function decodeXml(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function calcRetailPrice(buyPrice) {
  const mult = buyPrice < 5000 ? 1.40 : 1.20;
  return Math.ceil((buyPrice * mult) / 10) * 10;
}

export default async (req) => {
  const url = new URL(req.url);
  const rawQ = (url.searchParams.get("q") || "").trim();
  const cleanQ = rawQ.replace(/[^A-Za-z0-9\-]/g, "");

  if (cleanQ.length < 3 || cleanQ.length > 24) {
    return Response.json({ error: "Введите корректный артикул (от 3 символов)" }, { status: 400 });
  }

  const getEnv = (k) => (globalThis.Netlify?.env?.get ? globalThis.Netlify.env.get(k) : undefined) || process.env[k];
  const KEY1 = getEnv("ROSSKO_KEY1");
  const KEY2 = getEnv("ROSSKO_KEY2");
  const DELIVERY_ID = getEnv("ROSSKO_DELIVERY_ID") || "000000002";
  const ADDRESS_ID = getEnv("ROSSKO_ADDRESS_ID") || "6847";
  const MARKUP = parseFloat(getEnv("MARKUP_SITE") || "1.20") || 1.20;

  if (!KEY1 || !KEY2) {
    return Response.json({ error: "API Rossko не настроен на сервере" }, { status: 500 });
  }

  const soap = `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:api="http://api.rossko.ru/">
  <soap:Body>
    <api:GetSearch>
      <api:KEY1>${KEY1}</api:KEY1>
      <api:KEY2>${KEY2}</api:KEY2>
      <api:text>${cleanQ}</api:text>
      <api:delivery_id>${DELIVERY_ID}</api:delivery_id>
      <api:address_id>${ADDRESS_ID}</api:address_id>
    </api:GetSearch>
  </soap:Body>
</soap:Envelope>`;

  try {
    const resp = await fetch("http://api.rossko.ru/service/v2.1/GetSearch", {
      method: "POST",
      headers: {
        "Content-Type": "text/xml; charset=utf-8",
        SOAPAction: "http://api.rossko.ru/GetSearch",
      },
      body: soap,
    });

    if (!resp.ok) {
      return Response.json({ error: `Ошибка поставщика (${resp.status})` }, { status: 502 });
    }

    const xml = await resp.text();
    // Вытаскиваем каждый <Part> (включая вложенные в <crosses>), но внутри каждого берем только его собственный блок до <crosses>
    const rawParts = xml.split(/<(?:[a-zA-Z0-9_]+:)?Part\b[^>]*>/i).slice(1);

    const normQ = cleanQ.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
    const seen = new Set();
    const items = [];

    for (const chunk of rawParts) {
      const ownBlock = chunk.split(/<(?:[a-zA-Z0-9_]+:)?crosses\b[^>]*>/i)[0].split(/<\/(?:[a-zA-Z0-9_]+:)?Part>/i)[0];
      const brand = decodeXml(extractTag(ownBlock, "brand"));
      const partnumber = decodeXml(extractTag(ownBlock, "partnumber"));
      const name = decodeXml(extractTag(ownBlock, "name"));
      if (!partnumber) continue;

      const key = `${brand.toUpperCase()}|${partnumber.toUpperCase()}`;
      if (seen.has(key)) continue;

      const stockBlocks = ownBlock.match(/<(?:[a-zA-Z0-9_]+:)?stock\b[^>]*>[\s\S]*?<\/(?:[a-zA-Z0-9_]+:)?stock>/gi) || [];
      let best = null;

      for (const sb of stockBlocks) {
        const price = parseFloat(extractTag(sb, "price") || "0");
        const count = extractTag(sb, "count") || "0";
        const delivery = parseInt(extractTag(sb, "delivery") || "99", 10);
        if (price > 0 && count !== "0") {
          const fast = delivery <= 2 ? 0 : 1;
          if (
            !best ||
            fast < best.fast ||
            (fast === best.fast && delivery < best.delivery) ||
            (fast === best.fast && delivery === best.delivery && price < best.price)
          ) {
            best = { fast, delivery, price, count };
          }
        }
      }

      if (best) {
        seen.add(key);
        const exact = partnumber.replace(/[^A-Za-z0-9]/g, "").toUpperCase() === normQ;
        items.push({
          exact,
          brand,
          partnumber,
          name: name.slice(0, 70),
          price: calcRetailPrice(best.price),
          count: best.count,
          delivery: best.delivery,
        });
      }
    }

    items.sort((a, b) => {
      if (a.exact !== b.exact) return a.exact ? -1 : 1;
      const af = a.delivery <= 2 ? 0 : 1;
      const bf = b.delivery <= 2 ? 0 : 1;
      if (af !== bf) return af - bf;
      if (a.delivery !== b.delivery) return a.delivery - b.delivery;
      return a.price - b.price;
    });

    // Если есть быстрые позиции (до 5 дней), убираем долгие склады (8-20 дней), чтобы не захламлять выдачу
    const fastOnly = items.filter((x) => x.delivery <= 5);
    const finalItems = fastOnly.length >= 3 ? fastOnly : items;

    return Response.json(
      { query: cleanQ.toUpperCase(), total: finalItems.length, items: finalItems.slice(0, 10) },
      { headers: { "Cache-Control": "public, max-age=300" } }
    );
  } catch (err) {
    return Response.json({ error: "Не удалось получить данные со склада" }, { status: 502 });
  }
};
