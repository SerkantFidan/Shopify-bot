import path from 'path';
import nodemailer from 'nodemailer';

export function registerSalesMonitor(app, { shopifyGraphQL, requireAdmin, ai }) {
  const REPORT_TO = process.env.REPORT_TO_EMAIL || 'steve@kcadepot.com';

  async function fetchPayingCustomers(minDaysInactive = 30) {
    const query = `{
      orders(first: 250, sortKey: CREATED_AT, reverse: true) {
        edges {
          node {
            id
            name
            createdAt
            totalPriceSet { shopMoney { amount currencyCode } }
            customer {
              id
              displayName
              email
              phone
              tags
              numberOfOrders
              amountSpent { amount currencyCode }
            }
            lineItems(first: 4) {
              edges { node { title quantity } }
            }
          }
        }
      }
    }`;
    const data = await shopifyGraphQL(query);
    const now = Date.now();
    const seen = new Map();

    for (const { node: order } of data.orders.edges) {
      const cust = order.customer;
      if (!cust?.id || seen.has(cust.id)) continue;

      const orderCount = parseInt(cust.numberOfOrders || '1', 10);
      if (orderCount < 1) continue;

      const lastDate = new Date(order.createdAt);
      const daysSince = Math.floor((now - lastDate.getTime()) / (1000 * 60 * 60 * 24));
      seen.set(cust.id, true);

      if (daysSince < minDaysInactive) continue;

      const tagsLower = (cust.tags || []).map(t => t.toLowerCase());
      const tier = tagsLower.some(t => t.includes('wholesal')) ? 'Wholesaler'
        : tagsLower.some(t => t.includes('dealer')) ? 'Dealer'
        : tagsLower.some(t => t.includes('contract')) ? 'Contractor'
        : 'Retail';

      const urgency = daysSince >= 90 ? 'Dormant (90d+)'
        : daysSince >= 60 ? 'At Risk (60-89d)'
        : 'Due (30-59d)';

      const recommendedAction = (daysSince >= 60 || tier !== 'Retail') && cust.phone
        ? 'Call + Email'
        : cust.email ? 'Email Follow-Up' : 'Call';

      const lastItems = (order.lineItems?.edges || [])
        .map(({ node: li }) => `${li.quantity}x ${li.title}`)
        .join(', ') || 'Hardware order';

      seen.set(cust.id, {
        id: cust.id,
        name: cust.displayName || cust.email || 'Customer',
        email: cust.email || '',
        phone: cust.phone || '',
        tier,
        orderCount,
        lifetimeSpend: parseFloat(cust.amountSpent?.amount || '0').toFixed(2),
        lastOrderName: order.name,
        lastOrderDate: lastDate.toISOString().slice(0, 10),
        lastOrderTotal: parseFloat(order.totalPriceSet?.shopMoney?.amount || '0').toFixed(2),
        lastItems,
        daysSince,
        urgency,
        recommendedAction
      });
    }

    return Array.from(seen.values())
      .filter(v => typeof v === 'object')
      .sort((a, b) => b.daysSince - a.daysSince);
  }

  async function enrichWithOutreachScripts(customers) {
    if (!ai || !customers.length) return customers;
    const top = customers.slice(0, 20);
    try {
      const summaryLines = top.map((c, i) =>
        `${i}: Name="${c.name}" | Tier="${c.tier}" | DaysInactive=${c.daysSince} | Orders=${c.orderCount} | Lifetime=$${c.lifetimeSpend} | LastOrder="${c.lastItems}" ($${c.lastOrderTotal} on ${c.lastOrderDate})`
      ).join('\n');

      const res = await ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: `You are the Sales Manager for KCA Depot (cabinet & architectural hardware supplier carrying Häfele, Kesseböhmer, etc.).
For each inactive buyer below, write:
1. "emailSubject": concise, friendly check-in subject line.
2. "emailBody": short 3-sentence personalized reorder email referencing their last items.
3. "callNote": 1-sentence talking point for a quick phone call.

Return ONLY valid JSON mapping index ("0", "1", ...) to {"emailSubject","emailBody","callNote"}:\n${summaryLines}`
      });
      const match = (res.text || '').match(/\{[\s\S]*\}/);
      if (match) {
        const parsed = JSON.parse(match[0]);
        top.forEach((c, i) => {
          if (parsed[String(i)]) {
            c.emailSubject = parsed[String(i)].emailSubject || '';
            c.emailBody = parsed[String(i)].emailBody || '';
            c.callNote = parsed[String(i)].callNote || '';
          }
        });
      }
    } catch {}
    return customers;
  }

  async function sendWeeklyReportEmail(minDays = 30) {
    const raw = await fetchPayingCustomers(minDays);
    const customers = await enrichWithOutreachScripts(raw);

    if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
      throw new Error('Missing SMTP_USER or SMTP_PASS in Render Environment Variables.');
    }

    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: parseInt(process.env.SMTP_PORT || '465', 10),
      secure: parseInt(process.env.SMTP_PORT || '465', 10) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
    });

    const rowsHtml = customers.length
      ? customers.map(c => `
        <tr>
          <td style="padding:10px;border-bottom:1px solid #e2e8f0;"><strong>${c.name}</strong><br><span style="color:#64748b;font-size:12px;">${c.tier} • ${c.orderCount} orders ($${c.lifetimeSpend})</span></td>
          <td style="padding:10px;border-bottom:1px solid #e2e8f0;"><strong>${c.daysSince} days ago</strong><br><span style="color:#64748b;font-size:12px;">${c.lastOrderDate} (${c.lastOrderName})</span></td>
          <td style="padding:10px;border-bottom:1px solid #e2e8f0;font-size:13px;">${c.lastItems}</td>
          <td style="padding:10px;border-bottom:1px solid #e2e8f0;"><strong>${c.recommendedAction}</strong><br><span style="font-size:12px;">${c.phone ? `📞 ${c.phone}<br>` : ''}${c.email ? `✉️ ${c.email}` : ''}</span></td>
          <td style="padding:10px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#334155;">${c.callNote || 'Check in on upcoming cabinet projects.'}</td>
        </tr>`).join('')
      : `<tr><td colspan="5" style="padding:16px;text-align:center;color:#64748b;">All past buyers have ordered within the last ${minDays} days!</td></tr>`;

    const html = `
      <div style="font-family:Arial,sans-serif;max-width:860px;margin:0 auto;color:#0f172a;">
        <h2 style="color:#0284c7;">KCA Depot — Weekly Sales &amp; Reorder Follow-Up Report</h2>
        <p>Active buyers with <strong>1+ past orders</strong> who have not purchased in <strong>${minDays}+ days</strong>: <strong>${customers.length} customer(s)</strong>.</p>
        <table style="width:100%;border-collapse:collapse;text-align:left;font-size:14px;">
          <thead>
            <tr style="background:#f1f5f9;">
              <th style="padding:10px;">Customer</th>
              <th style="padding:10px;">Last Purchase</th>
              <th style="padding:10px;">Last Items</th>
              <th style="padding:10px;">Action &amp; Contact</th>
              <th style="padding:10px;">Call / Email Note</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <p style="margin-top:16px;font-size:12px;color:#64748b;">Manage follow-ups anytime at https://shopify-bot-vylm.onrender.com/sales</p>
      </div>`;

    await transporter.sendMail({
      from: `"KCA Depot Sales Bot" <${process.env.SMTP_USER}>`,
      to: REPORT_TO,
      subject: `KCA Depot Weekly Sales Follow-Up (${customers.length} Inactive Buyers — ${new Date().toLocaleDateString('en-US')})`,
      html
    });

    return { sentTo: REPORT_TO, count: customers.length };
  }

  // Dashboard UI route
  app.get('/sales', (req, res) => res.sendFile(path.resolve('public/sales.html')));

  // Live API for /sales dashboard
  app.get('/api/sales/inactive', requireAdmin, async (req, res) => {
    try {
      const minDays = parseInt(req.query.days || '30', 10);
      const raw = await fetchPayingCustomers(minDays);
      const customers = await enrichWithOutreachScripts(raw);
      res.json({ success: true, count: customers.length, customers });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Manual POST trigger from /sales button
  app.post('/api/sales/send-weekly-email', requireAdmin, async (req, res) => {
    try {
      const minDays = parseInt(req.body?.days || '30', 10);
      const info = await sendWeeklyReportEmail(minDays);
      res.json({ success: true, ...info });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // 1-tap bookmarkable trigger (requires ?password=YOUR_ADMIN_PASSWORD in URL)
  app.get('/api/sales/run-now', requireAdmin, async (req, res) => {
    try {
      const minDays = parseInt(req.query.days || '30', 10);
      const info = await sendWeeklyReportEmail(minDays);
      res.send(`<body style="font-family:-apple-system,sans-serif;background:#0f172a;color:#38bdf8;padding:40px;text-align:center;">
        <h2>✅ Report Sent to ${info.sentTo}</h2>
        <p style="color:#f8fafc;">Found <b>${info.count}</b> inactive buyer(s) (${minDays}+ days).</p>
      </body>`);
    } catch (err) {
      res.status(500).send(`Error: ${err.message}`);
    }
  });

  // Built-in Monday 8:00 AM EST automatic scheduler
  let lastSentWeekKey = '';
  setInterval(async () => {
    try {
      const now = new Date();
      const est = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
      const weekKey = `${est.getFullYear()}-${est.getMonth() + 1}-${est.getDate()}`;
      if (est.getDay() === 1 && est.getHours() === 8 && lastSentWeekKey !== weekKey) {
        lastSentWeekKey = weekKey;
        await sendWeeklyReportEmail(30);
        console.log(`Weekly sales report sent to ${REPORT_TO}`);
      }
    } catch (err) {
      console.error('Weekly sales report error:', err.message);
    }
  }, 15 * 60 * 1000);
}
