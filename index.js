// sweet-whatsapp/index.js
//
// שרת הווצאפ של "המתוקים של בני".
//
// שני תפקידים, ולא יותר:
//   1. חיבור מספר הווצאפ של החנות בסריקת QR מתוך הדשבורד.
//   2. העברת כל הודעה פרטית נכנסת ל-webhook של קליטת ההזמנות ב-sweet-backend.
//
// השרת הזה **חייב** תהליך מתמיד עם דיסק: תיקיית auth_data/ היא הזהות של החיבור,
// ומחיקתה = סריקה מחדש. הוא אינו יכול לרוץ על Vercel או על כל פלטפורמה
// חסרת-מצב, גם אם sweet-backend רץ שם.
//
// סשן **יחיד** — חנות אחת, מספר אחד. אין כאן מפת לקוחות ואין userId.

require("dotenv").config();

const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const cors = require("cors");
const crypto = require("crypto");
const pino = require("pino");
const jwt = require("jsonwebtoken");
const qrcodeTerminal = require("qrcode-terminal");
const { Server } = require("socket.io");

const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestWaWebVersion,
  DisconnectReason,
  proto,
} = require("@whiskeysockets/baileys");

const { collectMessage, senderJid } = require("./functions/collectMessage");
const { convertPhone } = require("./functions/convertPhone");
const { forwardToBackend } = require("./functions/forwardToBackend");

// הסימון ש-Baileys שמה על הודעה שלא הצליחה להיפענח
const CIPHERTEXT_STUB = proto.WebMessageInfo.StubType.CIPHERTEXT;

// ─────────────────────────────────────────────────────────────────────────────
//  הגדרות
// ─────────────────────────────────────────────────────────────────────────────

const PORT = Number(process.env.PORT) || 3009;
const RUNNING = process.env.RUNNING;
// הודעות שהצטברו בזמן ניתוק נקלטות עד גיל כזה — מכסה סוף שבוע וחג
const OFFLINE_MAX_AGE_MS = 96 * 60 * 60 * 1000;
const AUTH_FOLDER = path.join(__dirname, "auth_data");
const DEAD_AUTH_FOLDER = path.join(__dirname, "auth_data.bad");

const ORIGINS = (process.env.CORS_ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const log = pino({ level: "info" });

const app = express();

// מאחורי nginx כל הבקשות מגיעות מ-127.0.0.1. בלי ההגדרה הזו `req.ip` זהה
// לכולם, וחסימת ניחוש המפתחות הייתה נועלת את **כל** המשתמשים יחד — כולל
// הדשבורד — אחרי 10 ניסיונות כושלים של תוקף בודד.
//
// הערך 1 = לסמוך על שכבת פרוקסי אחת בלבד (ה-nginx שלנו). ‏true היה מאפשר
// לכל אחד לזייף X-Forwarded-For ולעקוף את החסימה.
app.set("trust proxy", 1);

app.use(express.json({ limit: "1mb" }));
app.use(cors({ origin: ORIGINS.length ? ORIGINS : true }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: ORIGINS.length ? ORIGINS : true,
    methods: ["GET", "POST"],
  },
  // ‏polling נשאר ראשון בכוונה: מאחורי nginx או פרוקסי שלא מעביר Upgrade,
  // חיבור websocket-only נכשל בשקט ולא מגיע QR לדשבורד.
  transports: ["polling", "websocket"],
});

// ─────────────────────────────────────────────────────────────────────────────
//  מצב החיבור
// ─────────────────────────────────────────────────────────────────────────────

let client = null;
let currentQr = null;
let isConnected = false;
let reconnectDelay = 1000;

// ניתוקי 500 ברצף (קובע את ההשהיה), ומתי התחיל רצף שאין בו שום חיבור מוצלח.
// הסשן נחשב פגום רק אחרי זמן כזה: 500 מגיע גם כשהשרתים של וואטסאפ נופלים.
let badSessionStreak = 0;
let badSessionSince = null;
const BAD_SESSION_GRACE_MS = 30 * 60 * 1000;
let stableTimer = null;

// מזהה דור לכל מופע Baileys.
//
// סוקט שנסגר אינו מפסיק לפלוט אירועים מיד. בלי הבידוד הזה, מופע ישן שפולט
// 'close' אחרי שכבר נוצר מופע חדש היה מאפס את currentQr ואת isConnected של
// החדש — כלומר QR תקף שנעלם מהמסך בלי סיבה נראית לעין.
let epoch = 0;

// יצירת מופע מסודרת בתור. שתי יצירות במקביל היו מייצרות שני סוקטים חיים
// שכותבים לאותה תיקיית auth, וזה מסלול ודאי ל-Bad MAC ולסשן זומבי.
let queue = Promise.resolve();

/** מצב החיבור הנוכחי, בשם האירוע שהדשבורד מאזין לו. */
const connectionState = () => {
  if (isConnected) return "whatsapp-connected";
  if (currentQr) return "qr";
  return "whatsapp-authenticated"; // בדרך — לא מנותק ועדיין בלי QR
};

// ─────────────────────────────────────────────────────────────────────────────
//  Baileys
// ─────────────────────────────────────────────────────────────────────────────

/** ניתוק מסודר של מופע ישן, כדי שלא יישאר סוקט פתוח ברקע. */
function teardown(sock) {
  if (!sock) return;
  try {
    sock.ev.removeAllListeners("connection.update");
    sock.ev.removeAllListeners("creds.update");
    sock.ev.removeAllListeners("messages.upsert");
  } catch (err) {
    log.warn(`ניקוי מאזינים נכשל: ${err.message}`);
  }
  try {
    if (typeof sock.end === "function") sock.end(undefined);
    else sock.ws?.close();
  } catch (err) {
    log.warn(`סגירת הסוקט הישן נכשלה: ${err.message}`);
  }
}

// גרסה שנבדקה ועבדה (01/12/2026). משמשת רק אם המשיכה נכשלה עוד לפני שהצליחה פעם אחת.
let lastGoodVersion = [2, 3000, 1056658690];

/**
 * גרסת WhatsApp Web הנוכחית, ישירות מ-web.whatsapp.com.
 *
 * ‏fetchLatestBaileysVersion **אינה** מספיקה: היא מחזירה את הגרסה שרשומה
 * במאגר של Baileys, שאינה מתעדכנת לעתים קרובות. ב-01/12/2026 וואטסאפ הפסיקה
 * לקבל אותה, וכל חיבור נסגר בקוד 405. הפונקציה אינה זורקת — כישלון מסומן
 * ב-isLatest=false, ואז הגרסה שהוחזרה היא הישנה שבספרייה ואסור להשתמש בה.
 */
async function resolveWaVersion() {
  const { version, isLatest, error } = await fetchLatestWaWebVersion({
    signal: AbortSignal.timeout(10000),
  });
  if (isLatest) {
    lastGoodVersion = version;
  } else {
    log.warn(
      `משיכת גרסת WhatsApp Web נכשלה (${error?.message || "לא ידוע"}) — ` +
        `משתמשים ב-${lastGoodVersion.join(".")}`
    );
  }
  return lastGoodVersion;
}

async function buildClient() {
  const myEpoch = ++epoch;

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);

  const version = await resolveWaVersion();

  // ‏printQRInTerminal הוסרה בגרסה 7 (מדפיסה אזהרת deprecation). ה-QR מטופל
  // כאן ידנית באירוע connection.update — גם לדשבורד וגם לקונסול.
  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: process.env.BAILEYS_LOG_LEVEL || "warn" }),
    // ברירת המחדל מפילה שאילתות כבדות בטיימאאוט
    defaultQueryTimeoutMs: undefined,
    keepAliveIntervalMs: 15000,
    // אין צורך בהיסטוריית ההודעות הישנה — היא מאטה את ההתחברות משמעותית
    // ואנחנו קולטים רק הודעות שמגיעות מעכשיו והלאה.
    syncFullHistory: false,
    markOnlineOnConnect: false,
  });

  bindEvents(sock, saveCreds, myEpoch);
  client = sock;

  log.info(`מופע Baileys נוצר (דור ${myEpoch}, גרסת פרוטוקול ${version.join(".")})`);
}

/** יצירת מופע חדש. קריאות מקבילות נכנסות לתור ואף אחת לא נבלעת. */
function createClient() {
  queue = queue
    .then(() => buildClient())
    .catch((err) => {
      log.error(`יצירת מופע Baileys נכשלה: ${err.message}`);
      scheduleReconnect();
    });
  return queue;
}

/**
 * חיבור מחדש מושהה. אם נוצר בינתיים מופע אחר, או שהמשתמש התנתק, הוא מתבטל —
 * אחרת היו נפתחים שני סוקטים על אותו auth_data.
 */
function reconnectIn(delay) {
  const scheduledEpoch = epoch;
  setTimeout(() => {
    if (scheduledEpoch === epoch) createClient();
  }, delay);
}

function scheduleReconnect() {
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, 60000);
  log.info(`ניסיון התחברות מחדש בעוד ${delay}ms`);
  reconnectIn(delay);
}

function wipeSession(keepCopy) {
  try {
    if (fs.existsSync(AUTH_FOLDER)) {
      if (keepCopy) {
        fs.rmSync(DEAD_AUTH_FOLDER, { recursive: true, force: true });
        fs.renameSync(AUTH_FOLDER, DEAD_AUTH_FOLDER);
        log.warn(`תיקיית הסשן הועברה ל-${DEAD_AUTH_FOLDER} — נדרשת סריקה מחדש`);
        return;
      }
      fs.rmSync(AUTH_FOLDER, { recursive: true, force: true });
      log.warn("תיקיית הסשן נמחקה — נדרשת סריקה מחדש");
    }
  } catch (err) {
    log.error(`מחיקת תיקיית הסשן נכשלה: ${err.message}`);
  }
}

/**
 * מחיקת הסשן ויצירת מופע חדש. המחיקה נכנסת לאותו תור של היצירה — בלעדיה שתי
 * בקשות ניתוק צמודות היו מוחקות את auth_data בזמן ש-buildClient של הקודמת
 * כותב אליו, וזה מסלול ודאי ל-Bad MAC ולסשן זומבי.
 */
function wipeAndRecreate({ keepCopy = false } = {}) {
  badSessionStreak = 0;
  badSessionSince = null;
  queue = queue.then(() => wipeSession(keepCopy)); // wipeSession בולעת שגיאות — התור לא נשבר
  return createClient();
}

function bindEvents(sock, saveCreds, myEpoch) {
  /** אירוע ממופע שכבר הוחלף — מתעלמים ממנו. */
  const stale = () => myEpoch !== epoch;

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update) => {
    if (stale()) return;

    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      currentQr = qr;
      isConnected = false;
      // מה שעובר ברשת הוא מחרוזת בלבד; הדשבורד מצייר אותה עם qrcode.react.
      io.emit("qr", qr);
      log.info("קוד QR חדש נוצר — ממתין לסריקה");
      qrcodeTerminal.generate(qr, { small: true });
    }

    if (connection === "open") {
      currentQr = null;
      isConnected = true;
      reconnectDelay = 1000;
      badSessionSince = null;
      // הרצף מתאפס רק אחרי דקה יציבה, אחרת לולאת "נפתח ונסגר" מתחדשת בלי השהיה
      clearTimeout(stableTimer);
      stableTimer = setTimeout(() => (badSessionStreak = 0), 60 * 1000);
      io.emit("whatsapp-connected", { message: "WhatsApp is ready" });
      log.info(`ווצאפ מחובר: ${sock.user?.id || ""}`);
    }

    if (connection === "close") {
      isConnected = false;
      clearTimeout(stableTimer);
      const code = lastDisconnect?.error?.output?.statusCode;

      // 515 הוא המצב הרגיל מיד אחרי סריקה מוצלחת — Baileys סוגרת ופותחת מחדש.
      // מי שמתייחס אליו כשגיאה יראה כל סריקה "נכשלת".
      const transient = [
        DisconnectReason.restartRequired, // 515
        DisconnectReason.connectionClosed, // 428
        DisconnectReason.connectionLost, // 408 (= timedOut)
        DisconnectReason.unavailableService, // 503
      ].includes(code);

      // סשן שאי אפשר להציל — התיקייה נמחקת ונוצר QR חדש.
      //
      // ‏badSession (500) אינו כאן לבדו: Baileys נותנת 500 לכל שגיאת stream שאינה
      // מוכרת לה. ב-01/12/2026 שגיאה כזו, סביב אישור של סטטוס, מחקה סשן תקין.
      // הוא נחשב פגום רק אחרי חצי שעה של כישלונות בלי שום חיבור מוצלח ביניהם.
      const isBadSession = code === DisconnectReason.badSession;
      if (isBadSession) {
        badSessionStreak += 1;
        badSessionSince ??= Date.now();
      }
      const sessionIsDead =
        isBadSession && Date.now() - badSessionSince >= BAD_SESSION_GRACE_MS;
      const unrecoverable = [
        DisconnectReason.loggedOut, // 401 — נותק מהטלפון
        DisconnectReason.forbidden, // 403 — החשבון נחסם
        DisconnectReason.multideviceMismatch, // 411 — נדרשת סריקה מחדש
      ].includes(code) || sessionIsDead;

      teardown(sock);
      client = null;

      if (unrecoverable) {
        log.warn(`ניתוק סופי (קוד ${code}) — מנקה את הסשן`);
        currentQr = null;
        io.emit("whatsapp-disconnected", { code });
        // סשן שמת בגלל 500 נשמר בצד — אם ההכרעה שגויה אפשר לשחזר בלי סריקה
        wipeAndRecreate({ keepCopy: sessionIsDead }); // יפיק QR חדש מיד
        return;
      }

      // ‏connectionReplaced (440): מישהו אחר חיבר את אותו מספר, או שאותו סשן
      // נפתח פעמיים. התחברות אוטומטית כאן היא **לולאה אינסופית** — כל צד גונב
      // את החיבור מהשני בתורו. לכן עוצרים ומודיעים, והחלטה היא של אדם.
      //
      // הסשן **אינו** נמחק: הוא תקין, הוא פשוט נלקח.
      if (code === DisconnectReason.connectionReplaced) {
        log.error(
          "החיבור נלקח ע\"י מופע אחר (440). ייתכן ששרת ווצאפ נוסף רץ על אותו " +
            "auth_data, או שהמספר חובר במקום אחר. ההתחברות האוטומטית נעצרה — " +
            "יש לוודא שרץ מופע אחד בלבד ולהפעיל מחדש."
        );
        currentQr = null;
        io.emit("whatsapp-disconnected", { code });
        return;
      }

      // ‏Baileys **אינה** מתחברת מחדש מעצמה. סוקט שנסגר הוא סוקט מת, ולכן כל
      // סגירה שאינה סופית מחייבת יצירת מופע חדש — אחרת השרת שותק עד ריסטארט.
      log.warn(`החיבור נסגר (קוד ${code ?? "לא ידוע"}) — מתחבר מחדש`);
      if (isBadSession) {
        reconnectIn(Math.min(1000 * 2 ** (badSessionStreak - 1), 60000));
      } else if (transient) {
        reconnectDelay = 1000;
        reconnectIn(1000);
      } else {
        scheduleReconnect();
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (stale()) return;

    // כל חבילה נרשמת, כולל כזו שתיזרק מיד.
    //
    // בלי השורה הזו "לא רואים כלום בלוג" הוא דו-משמעי: אי אפשר להבחין בין
    // "שום הודעה לא הגיעה לשרת" לבין "הגיעה ונזרקה על ידי מסנן". ההבדל הזה
    // הוא בדיוק מה שצריך כדי לאבחן, ולכן הוא לא נשאר שקט.
    log.info(`חבילת הודעות: ${messages.length}, type=${type}`);

    // ‏"notify" — הודעה שהגיעה עכשיו. "append" — הודעה שחיכתה בשרתי וואטסאפ
    // בזמן שהיינו מנותקים (Baileys מסמנת כך כל הודעה עם offline), ולכן היא
    // הזמנה לכל דבר. היא נמסרת פעם אחת בלבד: דילוג עליה = הזמנה שאבדה.
    // כפילות נחסמת בבקאנד לפי externalId; הגיל נבדק לכל הודעה בנפרד למטה.
    if (type !== "notify" && type !== "append") {
      log.info(`  ⤷ מדולג: type=${type} (סנכרון היסטוריה, לא הודעה חדשה)`);
      return;
    }

    if (RUNNING !== "yes") {
      log.info(`RUNNING אינו "yes" — ${messages.length} הודעות לא מועברות`);
      return;
    }

    // כל ההודעות בחבילה, לא רק הראשונה. ווצאפ מוסרת מספר הודעות באירוע אחד,
    // ועיבוד messages[0] בלבד מאבד הזמנות בשקט.
    for (const message of messages) {
      try {
        const jid = message?.key?.remoteJid || "";
        // המספר האמיתי, גם כשווצאפ ממענת ב-LID אטום במקום בטלפון
        const from = convertPhone(senderJid(message?.key)) || jid.split("@")[0];

        // ה-JID הגולמי נרשם תמיד. בלעדיו אי אפשר להבחין בין הודעה פרטית
        // לבין הודעה בקבוצה — כי בקבוצה `participantPn` הוא המספר של השולח,
        // ושתיהן נראות זהות בלוג. ההבחנה הזו עלתה לנו סיבוב שלם של אבחון.
        const ctx = `${from} [${jid}${message?.key?.fromMe ? " fromMe" : ""}]`;

        // ── סינון לפי סוג הצ'אט — לפני כל דבר אחר ──
        //
        // הסדר קריטי: כישלון פענוח בקבוצה הוא שכיח ולא מזיק (אין עדיין
        // sender-key לקבוצות קיימות אחרי חיבור מכשיר חדש). אם בודקים אותו
        // לפני הסינון, כל רעש קבוצתי נראה כמו הזמנה פרטית שאבדה.
        if (jid.endsWith("@g.us")) {
          log.info(`  ⤷ ${ctx}: מדולג — קבוצה`);
          continue;
        }
        if (jid.endsWith("@newsletter") || jid === "status@broadcast") {
          log.info(`  ⤷ ${ctx}: מדולג — ערוץ/סטטוס`);
          continue;
        }
        if (message?.key?.fromMe) {
          log.info(`  ⤷ ${ctx}: מדולג — נשלחה מהמספר המחובר עצמו`);
          continue;
        }

        if (type === "append") {
          // בלי חותמת זמן תקינה אין סיבה לזרוק — עדיף הודעה עודפת על הזמנה שאבדה
          const sentAt = Number(message.messageTimestamp) * 1000;
          const ageMs = sentAt > 0 ? Date.now() - sentAt : 0;
          if (ageMs > OFFLINE_MAX_AGE_MS) {
            log.info(`  ⤷ ${ctx}: מדולג — הודעה ישנה (לפני ${Math.round(ageMs / 3600000)} שעות)`);
            continue;
          }
          log.info(`  ⤷ ${ctx}: הודעה שהצטברה בזמן ניתוק`);
        }

        // ── הודעה פרטית שלא פוענחה — זה כבר רציני ──
        //
        // ‏"No session found to decrypt message" — אין סשן Signal מול השולח.
        // ‏Baileys מגיבה אוטומטית: שולחת receipt מסוג retry, ואחרי 5 שניות
        // מבקשת מהטלפון שסרק לשדר את התוכן מחדש. אם זה מצליח, ההודעה תגיע
        // שוב כאירוע נפרד — ואז היא תיקלט כרגיל.
        if (message?.messageStubType === CIPHERTEXT_STUB) {
          log.warn(
            `  ⤷ ${ctx}: הודעה פרטית לא פוענחה. Baileys ביקשה שידור חוזר — ` +
              `אם לא מגיעה שורת "מעביר לבקאנד" תוך ~10 שניות, השידור החוזר נכשל.`
          );
          continue;
        }

        if (!message?.message) {
          log.info(`  ⤷ ${ctx}: מדולג — בלי תוכן (stub=${message?.messageStubType ?? "—"})`);
          continue;
        }

        const payload = await collectMessage(message, { sock, logger: log });
        if (!payload) {
          log.info(`  ⤷ ${ctx}: מדולג — אין טקסט ואין קובץ (תגובה/אישור קריאה?)`);
          continue;
        }

        // הטלפון שנשלח לבקאנד חייב לבוא מכתובת של מספר אמיתי.
        //
        // הבדיקה היא על ה-JID ולא על הפורמט של המספר: לקוח עם מספר בין-לאומי
        // הוא תקין לגמרי ואסור שיזהיר, בעוד מזהה LID אטום הוא כן בעיה — הרשימה
        // הלבנה לא תמצא לו התאמה וההזמנה תיפול ל"שולח לא מוכר".
        if (!String(senderJid(message.key)).endsWith("@s.whatsapp.net")) {
          log.warn(
            `  ⤷ ${ctx}: לא חולצה כתובת עם מספר אמיתי (נשלח "${payload.phone}") — ` +
              `ההזמנה עלולה להגיע ל"שולח לא מוכר"`
          );
        }

        log.info(`  ⤷ ${payload.phone}: מעביר לבקאנד…`);
        await forwardToBackend(payload, log);
      } catch (err) {
        log.error(`טיפול בהודעה נכשל: ${err.message}`);
      }
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Socket.IO — הערוץ שדרכו ה-QR מגיע לדשבורד
// ─────────────────────────────────────────────────────────────────────────────

// ‏Socket.IO היה פתוח לחלוטין: כל מי שהגיע ל-/sweet-whatsapp/socket.io ושלח
// "init-whatsapp" קיבל את קוד ה-QR, כלומר יכול היה לחבר את חשבון הווצאפ של
// החנות למכשיר שלו. ההאזנה על 127.0.0.1 **אינה** מגנה כאן — הפרוקסי חושף את
// הנתיב לאינטרנט, ו-CORS חוסם רק דפדפנים. השער זהה לזה של ה-HTTP.
io.use((socket, next) => {
  const forwarded = socket.handshake.headers["x-forwarded-for"];
  const ip =
    forwarded?.split(",").pop()?.trim() || socket.handshake.address || "unknown";

  if (tooManyFailures(ip)) return next(new Error("יותר מדי ניסיונות"));

  const { role, reason } = checkAdminToken(socket.handshake.auth?.token);
  if (role) {
    clearFailures(ip);
    return next();
  }

  log.warn(`חיבור סוקט נדחה — ${reason}`);
  recordFailure(ip);
  return next(new Error("אין הרשאה"));
});

io.on("connection", (socket) => {
  log.info(`דשבורד התחבר: ${socket.id}`);

  socket.on("init-whatsapp", () => {
    const state = connectionState();
    // ‏qr נשלח עם המחרוזת; שאר האירועים בלי מטען.
    socket.emit(state, state === "qr" ? currentQr : { message: state });
  });

  socket.on("disconnect", () => log.info(`דשבורד התנתק: ${socket.id}`));
});

// ─────────────────────────────────────────────────────────────────────────────
//  HTTP
// ─────────────────────────────────────────────────────────────────────────────

app.get("/", (req, res) => res.send("sweet-whatsapp server is running"));

/**
 * חסימת ניחוש מפתחות. השרת חשוף לאינטרנט דרך nginx, ובלי תקרה אפשר לנסות
 * מפתחות ללא הגבלה. הספירה היא על כשלונות בלבד — בקשה תקינה לא נענשת.
 */
const failures = new Map(); // ip -> { count, resetAt }
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

const tooManyFailures = (ip) => {
  const entry = failures.get(ip);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    failures.delete(ip);
    return false;
  }
  return entry.count >= MAX_FAILURES;
};

const recordFailure = (ip) => {
  const entry = failures.get(ip);
  if (!entry || Date.now() > entry.resetAt) {
    failures.set(ip, { count: 1, resetAt: Date.now() + FAILURE_WINDOW_MS });
    return;
  }
  entry.count += 1;
};

// אימות מוצלח מאפס את המונה. בלי זה כשל תצורה בדשבורד (למשל תפקיד שלא היה
// ברשימה) הצטבר על כל טעינת מסך, וגם אחרי התיקון האדמין היה נעול ב-429 עד
// תום החלון. מי שהצליח להזדהות ממילא כבר עבר את השער, ולכן איפוס אינו מחליש
// את ההגנה מפני ניחוש מפתחות — הוא רק מונע נעילה עצמית של משתמש לגיטימי.
const clearFailures = (ip) => failures.delete(ip);

// ניקוי תקופתי — בלי זה המפה גדלה ללא גבול תחת סריקה מבוזרת.
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of failures) if (now > entry.resetAt) failures.delete(ip);
}, FAILURE_WINDOW_MS).unref();

/** השוואה בזמן קבוע — מונעת דליפת המפתח דרך מדידת זמני תגובה. */
const safeEqual = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

// תפקידי הצוות שרשאים לראות את הסטטוס ולנתק את הבוט.
// חייב לכלול את "Super Admin" — זהו תפקיד ברירת המחדל של המשתמש שנוצר
// ב-sweet-backend/script/create-admin.js וב-script/init-db.js, ובלעדיו דווקא
// בעל ההרשאות הגבוה ביותר קיבל 403 שקט על /status ו-/logout.
// אותה רשימה בדיוק כמו CUSTOMER_MANAGER_ROLES בבקאנד.
const ADMIN_ROLES = ["Admin", "Super Admin", "CEO"];

/**
 * אימות טוקן אדמין של הדשבורד. מחזיר { role } בהצלחה, או { reason } לדחייה.
 * משותף ל-HTTP ול-Socket.IO — שני הערוצים חושפים את אותו מידע ולכן חייבים
 * אותה רשימת תפקידים בדיוק.
 */
const checkAdminToken = (token) => {
  if (!process.env.JWT_SECRET) return { reason: "JWT_SECRET חסר בשרת" };
  if (!token) return { reason: "בלי טוקן" };
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (ADMIN_ROLES.includes(decoded.role)) return { role: decoded.role };
    return { reason: `תפקיד לא מורשה: ${decoded.role}` };
  } catch (err) {
    return { reason: `טוקן לא תקין: ${err.message}` };
  }
};

/**
 * אימות: טוקן אדמין של הדשבורד **או** ה-API key של שרת-לשרת.
 * זו אותה תבנית שסוכמה ב-sweet-backend/config/auth.js (isWhatsappServer),
 * ולכן הדשבורד יכול לקרוא לנתיבים האלה בלי שהמפתח יישב ב-bundle של הדפדפן.
 */
const requireAdmin = (req, res, next) => {
  const ip = req.ip || req.socket.remoteAddress || "unknown";

  if (tooManyFailures(ip)) {
    return res.status(429).json({ success: false, message: "יותר מדי ניסיונות" });
  }

  const apiKey = req.headers["x-api-key"];
  if (apiKey && safeEqual(apiKey, process.env.SWEET_WHATSAPP_API_KEY || "")) {
    clearFailures(ip);
    return next();
  }

  const { role, reason } = checkAdminToken(req.headers.authorization?.split(" ")[1]);
  if (role) {
    clearFailures(ip);
    return next();
  }

  // סיבת הדחייה נרשמת: בלי זה 403 מהדשבורד נראה בלוג בדיוק כמו בקשה שלא הגיעה.
  log.warn(`${req.method} ${req.path} נדחה — ${reason}`);
  recordFailure(ip);
  return res.status(403).json({ success: false, message: "אין הרשאה" });
};

app.get("/status", requireAdmin, (req, res) => {
  res.json({
    connected: isConnected,
    hasQr: Boolean(currentQr),
    running: RUNNING === "yes",
    user: client?.user?.id || null,
  });
});

// תקרה להודעת הניתוק לווצאפ. הניקוי המקומי חייב לקרות גם אם הצד השני שותק.
const LOGOUT_TIMEOUT_MS = 10000;

app.post("/logout", requireAdmin, async (req, res) => {
  try {
    const sock = client;
    client = null;
    currentQr = null;
    isConnected = false;

    if (sock) {
      // ‏logout מודיע לווצאפ; כישלון שלו — או תקיעה שלו — לא צריכים למנוע את
      // הניקוי המקומי. ‏defaultQueryTimeoutMs=undefined מבטל טיימאאוטים בכל
      // Baileys, ולכן בלי התקרה הזו סוקט תקוע היה משאיר את בקשת ה-HTTP פתוחה
      // בלי סוף — ומהמסך זה נראה בדיוק כמו "לחצתי אישור ולא קרה כלום".
      let timer;
      await Promise.race([
        sock.logout().catch((err) => log.warn(`logout: ${err.message}`)),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            log.warn(`ווצאפ לא ענתה תוך ${LOGOUT_TIMEOUT_MS}ms — ממשיכים לניקוי`);
            resolve();
          }, LOGOUT_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
      teardown(sock);
    }

    // ‏epoch מקודם לפני המחיקה, כדי שאירוע 'close' של המופע שזה עתה נסגר
    // לא ייכנס לענף ה"התחבר מחדש" ויתחרה ביצירה שלמטה.
    epoch += 1;

    io.emit("whatsapp-disconnected", { reason: "logout" });

    // נכנס לתור — גם אם יצירה אחרת בעיצומה, זו תרוץ אחריה ולא במקביל.
    wipeAndRecreate();

    res.json({ success: true, message: "ההתנתקות בוצעה בהצלחה" });
  } catch (err) {
    log.error(`התנתקות נכשלה: ${err.message}`);
    res.status(500).json({ success: false, message: "ההתנתקות נכשלה" });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
//  keep-alive
//
//  ‏Baileys כבר מקיימת keep-alive ברמת ה-WebSocket (keepAliveIntervalMs).
//  עדכון הנוכחות כאן הוא שכבה נוספת שנלקחה מפרויקטים קודמים שרצים בפרודקשן.
//
//  ⚠️ תופעת לוואי: 'available' מסמן את החשבון כמחובר, ווצאפ עשויה להפסיק
//  לדחוף התראות לטלפון עצמו. אם מישהו בחנות משתמש באותו מספר מהנייד —
//  PRESENCE_KEEPALIVE=no מכבה את זה.
// ─────────────────────────────────────────────────────────────────────────────

if (process.env.PRESENCE_KEEPALIVE !== "no") {
  setInterval(() => {
    if (!client?.user?.id) return;
    client
      .sendPresenceUpdate("available")
      .catch((err) => log.warn(`keep-alive נכשל: ${err.message}`));
  }, 59 * 1000);
}

// ─────────────────────────────────────────────────────────────────────────────
//  יציבות התהליך
// ─────────────────────────────────────────────────────────────────────────────

// דחייה לא מטופלת מפילה את Node כברירת מחדל. כאן זה היה מנתק את הווצאפ בגלל
// שגיאה צדדית, ולכן היא נרשמת והתהליך ממשיך — הסשן עצמו עדיין תקין.
process.on("unhandledRejection", (reason) => {
  log.error(`דחייה לא מטופלת: ${reason?.message || reason}`);
});

// חריגה לא מטופלת כן מפילה: אחרי כזו מצב התהליך אינו אמין, ועדיף שיעלה נקי.
// ‏auth_data שרד על הדיסק, ולכן העלייה מחדש אינה דורשת סריקה.
process.on("uncaughtException", (err) => {
  log.error(`חריגה לא מטופלת: ${err.message}`);
  process.exit(1);
});

let shuttingDown = false;
const shutdown = (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`התקבל ${signal} — סוגר בצורה מסודרת`);

  // עוצרים אירועים נכנסים לפני שסוגרים, כדי לא להיתפס באמצע כתיבת creds.
  epoch += 1;
  teardown(client);

  io.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// ─────────────────────────────────────────────────────────────────────────────
//  עלייה
// ─────────────────────────────────────────────────────────────────────────────

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    log.error(
      `פורט ${PORT} כבר תפוס. יש לסגור את התהליך האחר או לשנות PORT ב-.env.` +
        ` לאיתור: lsof -ti:${PORT}`
    );
  } else {
    log.error(`השרת נכשל בעלייה: ${err.message}`);
  }
  process.exit(1);
});

// ברירת המחדל היא לולאה מקומית בלבד, והשירות נחשף דרך הפרוקסי (Apache/nginx).
// ‏Socket.IO מאומת ב-io.use שלמעלה — בלי טוקן אדמין אי אפשר לשאוב את ה-QR
// ולחבר את השרת לחשבון ווצאפ אחר. הבינדינג המקומי הוא שכבה שנייה בלבד: הוא
// **אינו** מגן על נתיב שהפרוקסי חושף. לשינוי מכוון בלבד: SERVER_BIND_HOST=0.0.0.0
const BIND_HOST = process.env.SERVER_BIND_HOST || "127.0.0.1";

server.listen(PORT, BIND_HOST, () => {
  log.info(`sweet-whatsapp רץ על ${BIND_HOST}:${PORT}`);

  if (BIND_HOST === "0.0.0.0") {
    log.warn(
      "השרת מאזין על כל הממשקים. ל-Socket.IO אין אימות — קוד ה-QR חשוף " +
        "לכל מי שמגיע לפורט. יש להשתמש בזה רק מאחורי חומת אש."
    );
  }

  if (!ORIGINS.length) {
    log.warn(
      "CORS_ALLOWED_ORIGINS ריק — כל מקור מורשה להתחבר. יש להגדיר אותו בפרודקשן."
    );
  }
  if (RUNNING !== "yes") {
    log.warn('RUNNING אינו "yes" — הודעות נכנסות לא יועברו לקליטת ההזמנות');
  }
  if (!process.env.JWT_SECRET) {
    log.warn("JWT_SECRET חסר — הדשבורד לא יוכל לקרוא ל-/status ול-/logout");
  }
  if (!process.env.SWEET_WHATSAPP_API_KEY) {
    log.error("SWEET_WHATSAPP_API_KEY חסר — הודעות נכנסות לא יועברו לבקאנד");
  }
  if (!process.env.SWEET_ORDERS_WEBHOOK_URL) {
    log.error("SWEET_ORDERS_WEBHOOK_URL חסר — הודעות נכנסות לא יועברו לבקאנד");
  }

  // סשן קיים על הדיסק עולה מעצמו כאן; אין אחד — נוצר QR.
  createClient();
});
