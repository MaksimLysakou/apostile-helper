import { Telegraf, Markup } from "telegraf";
import { message } from "telegraf/filters";
import { connectToMongo } from "./dbInit";
import { DAYS_TO_CHECK } from ".";
import {
  DocType,
  getDocTypes,
  DOC_TYPE_REQUIRING_NAME,
  ApplicantDoc,
} from "./booking";
import {
  Applicant,
  deleteApplicant,
  findAndBook,
  getApplicant,
  markBooked,
  setAutoBook,
  upsertApplicant,
} from "./applicants";

console.log("Bot is starting...");

export const bot = new Telegraf(process.env.BOT_TOKEN || "");

const LANG = "RU" as const;

const mainKeyboard = Markup.keyboard([
  ["/status", "/slots"],
  ["/register", "/me"],
  ["/book", "/help"],
])
  .resize()
  .reply_markup;

// ---------------------------------------------------------------------------
// Registration wizard (in-memory state, persisted to Mongo on completion).
// ---------------------------------------------------------------------------

type WizardStep =
  | "surname"
  | "firstName"
  | "secondName"
  | "docName"
  | "docNumber";

type WizardState = {
  step: WizardStep;
  draft: Partial<Applicant>;
  docTypes: DocType[];
  pendingDoc: Partial<ApplicantDoc>;
};

const wizards = new Map<number, WizardState>();

// The /visits/docs API returns names keyed by lowercase lang codes ("ru"/"be").
const docTypeName = (dt?: DocType): string => {
  const names = dt?.names || {};
  return (
    names.ru ||
    names.be ||
    Object.values(names)[0] ||
    `Тип ${dt?.id ?? "?"}`
  );
};

const docTypeKeyboard = (docTypes: DocType[]) =>
  Markup.inlineKeyboard(
    docTypes.map((dt) => [
      Markup.button.callback(docTypeName(dt), `doc:${dt.id}`),
    ])
  );

bot.start(async (ctx) => {
  ctx.reply(
    "Привет! Я бот для отслеживания и автоматической записи на апостиль.\n\n" +
      "Команды:\n" +
      "/register — заполнить данные для записи\n" +
      "/me — показать мои данные и статус автозаписи\n" +
      "/book — записаться на ближайший слот прямо сейчас\n" +
      "/slots — свободные слоты, /status — статус бота",
    { reply_markup: mainKeyboard }
  );
  const { chats } = await connectToMongo();
  const chatId = ctx.chat.id;
  const exists = await chats.findOne({ chatId });
  if (!exists) {
    await chats.insertOne({ chatId });
  }
});

bot.command("register", async (ctx) => {
  const chatId = ctx.chat.id;
  wizards.set(chatId, {
    step: "surname",
    draft: { chatId, lang: LANG },
    docTypes: [],
    pendingDoc: {},
  });
  await ctx.reply(
    "Заполним данные для записи. В любой момент: /cancel.\n\nВыберите тип услуги:",
    Markup.inlineKeyboard([
      [Markup.button.callback("Апостиль", "svc:apostille")],
      [
        Markup.button.callback(
          "Предварительное засвидетельствование",
          "svc:precert"
        ),
      ],
    ])
  );
});

bot.command("cancel", async (ctx) => {
  if (wizards.delete(ctx.chat.id)) {
    await ctx.reply("Заполнение отменено.", { reply_markup: mainKeyboard });
  } else {
    await ctx.reply("Нечего отменять.");
  }
});

bot.action(/^svc:(apostille|precert)$/, async (ctx) => {
  const chatId = ctx.chat?.id;
  const state = chatId ? wizards.get(chatId) : undefined;
  await ctx.answerCbQuery();
  if (!state) return;

  const isApostille = ctx.match[1] === "apostille";
  state.draft.isApostille = isApostille;
  state.draft.isPreliminaryCertification = !isApostille;
  state.step = "surname";
  await ctx.editMessageText(
    `Тип услуги: ${isApostille ? "Апостиль" : "Предварительное засвидетельствование"}`
  );
  await ctx.reply("Введите фамилию:");
});

bot.action(/^doc:(\d+)$/, async (ctx) => {
  const chatId = ctx.chat?.id;
  const state = chatId ? wizards.get(chatId) : undefined;
  await ctx.answerCbQuery();
  if (!state) return;

  const docType = Number(ctx.match[1]);
  const docType_ = state.docTypes.find((d) => d.id === docType);
  state.pendingDoc = { docType };
  await ctx.editMessageText(`Тип документа: ${docTypeName(docType_)}`);

  if (docType === DOC_TYPE_REQUIRING_NAME) {
    state.step = "docName";
    await ctx.reply("Введите название документа:");
  } else {
    state.step = "docNumber";
    await ctx.reply("Введите номер документа:");
  }
});

bot.action(/^ab:(1|0)$/, async (ctx) => {
  const chatId = ctx.chat?.id;
  const state = chatId ? wizards.get(chatId) : undefined;
  await ctx.answerCbQuery();
  if (!state || !chatId) return;

  const autoBook = ctx.match[1] === "1";
  const draft = state.draft;
  const applicant: Omit<Applicant, "createdAt" | "updatedAt"> = {
    chatId,
    isApostille: !!draft.isApostille,
    isPreliminaryCertification: !!draft.isPreliminaryCertification,
    surname: draft.surname!,
    firstName: draft.firstName!,
    secondName: draft.secondName,
    docs: draft.docs!,
    lang: LANG,
    autoBook,
    booked: false,
  };
  await upsertApplicant(applicant);
  wizards.delete(chatId);

  await ctx.editMessageText(
    `Готово! Данные сохранены.\n${formatApplicant(applicant as Applicant)}\n\n` +
      (autoBook
        ? "Автозапись включена — забронирую первый появившийся слот."
        : "Автозапись выключена. Можно записаться вручную: /book.")
  );
});

// Toggle auto-booking from /me.
bot.action(/^abtoggle$/, async (ctx) => {
  const chatId = ctx.chat?.id;
  await ctx.answerCbQuery();
  if (!chatId) return;
  const applicant = await getApplicant(chatId);
  if (!applicant) {
    await ctx.reply("Сначала заполните данные: /register");
    return;
  }
  const next = !applicant.autoBook;
  await setAutoBook(chatId, next);
  await ctx.editMessageText(
    `${formatApplicant({ ...applicant, autoBook: next })}`,
    autoBookKeyboard(next)
  );
});

bot.on(message("text"), async (ctx, next) => {
  const chatId = ctx.chat.id;
  const state = wizards.get(chatId);
  const text = ctx.message.text.trim();

  // Commands and any text outside the wizard must fall through to the
  // command/hears handlers — otherwise this handler swallows the update.
  if (!state || text.startsWith("/")) return next();

  switch (state.step) {
    case "surname":
      state.draft.surname = text;
      state.step = "firstName";
      await ctx.reply("Введите имя:");
      break;

    case "firstName":
      state.draft.firstName = text;
      state.step = "secondName";
      await ctx.reply("Введите отчество (или «-», если нет):");
      break;

    case "secondName": {
      state.draft.secondName = text === "-" ? undefined : text;
      let docTypes: DocType[];
      try {
        docTypes = await getDocTypes(LANG);
      } catch (error) {
        console.error("getDocTypes failed:", error);
        await ctx.reply(
          "Не удалось получить список типов документов. Попробуйте позже: /register"
        );
        wizards.delete(chatId);
        return;
      }
      state.docTypes = docTypes;
      await ctx.reply("Выберите тип документа:", docTypeKeyboard(docTypes));
      // step advances via the doc:<id> action
      break;
    }

    case "docName":
      state.pendingDoc.docName = text;
      state.step = "docNumber";
      await ctx.reply("Введите номер документа:");
      break;

    case "docNumber": {
      state.pendingDoc.docNumber = text;
      state.draft.docs = [state.pendingDoc as ApplicantDoc];
      await ctx.reply(
        "Включить автозапись? Я сам забронирую первый появившийся слот.",
        Markup.inlineKeyboard([
          [Markup.button.callback("Да, автозапись", "ab:1")],
          [Markup.button.callback("Нет, только вручную", "ab:0")],
        ])
      );
      break;
    }
  }
});

// ---------------------------------------------------------------------------
// Info / management commands
// ---------------------------------------------------------------------------

const formatApplicant = (a: Applicant): string => {
  const service = a.isApostille
    ? "Апостиль"
    : "Предварительное засвидетельствование";
  const fio = [a.surname, a.firstName, a.secondName].filter(Boolean).join(" ");
  const docs = a.docs
    .map((d) => `тип ${d.docType}, № ${d.docNumber}`)
    .join("; ");
  const lines = [
    `Услуга: ${service}`,
    `ФИО: ${fio}`,
    `Документы: ${docs}`,
    `Автозапись: ${a.autoBook ? "включена" : "выключена"}`,
  ];
  if (a.booked) lines.push(`✅ Записан: ${a.bookedInfo}`);
  return lines.join("\n");
};

const autoBookKeyboard = (autoBook: boolean) =>
  Markup.inlineKeyboard([
    [
      Markup.button.callback(
        autoBook ? "Выключить автозапись" : "Включить автозапись",
        "abtoggle"
      ),
    ],
  ]);

bot.command("me", async (ctx) => {
  const applicant = await getApplicant(ctx.chat.id);
  if (!applicant) {
    await ctx.reply("Данные не заполнены. Заполните: /register");
    return;
  }
  await ctx.reply(
    formatApplicant(applicant),
    autoBookKeyboard(applicant.autoBook)
  );
});

bot.command("book", async (ctx) => {
  const chatId = ctx.chat.id;
  const applicant = await getApplicant(chatId);
  if (!applicant) {
    await ctx.reply("Сначала заполните данные: /register");
    return;
  }
  if (applicant.booked) {
    await ctx.reply(`Вы уже записаны: ${applicant.bookedInfo}`);
    return;
  }
  await ctx.reply("Ищу свободный слот и записываю...");
  const outcome = await findAndBook(applicant, DAYS_TO_CHECK);
  if (outcome.ok) {
    await markBooked(chatId, outcome.info);
    await ctx.reply(`✅ Запись оформлена: ${outcome.info}`);
  } else {
    await ctx.reply(`Не удалось записать: ${outcome.message}`);
  }
});

bot.command("delete", async (ctx) => {
  await deleteApplicant(ctx.chat.id);
  await ctx.reply("Данные удалены.");
});

bot.command("status", async (ctx) => {
  const { chats, meta, slots } = await connectToMongo();
  const chatCount = await chats.countDocuments();
  const lastUpdateDoc = await meta.findOne({ key: "lastUpdate" });
  const lastUpdate = lastUpdateDoc?.value;
  const slotCount = await slots.countDocuments();

  const replyMessage = `
    Текущий статус бота:
    - Бот запущен и работает.
    - Количество дней для проверки слотов: ${DAYS_TO_CHECK}
    - Количество чатов для уведомлений: ${chatCount}
    - Последнее обновление слотов: ${
      lastUpdate
        ? new Date(lastUpdate).toLocaleString("en-US", {
            timeZoneName: "short",
          })
        : "неизвестно"
    }
    - Количество слотов: ${slotCount}
    `;
  ctx.reply(replyMessage);
});

bot.command("slots", async (ctx) => {
  const { slots } = await connectToMongo();
  const slotDocs = await slots.find().toArray();
  if (slotDocs.length === 0) {
    ctx.reply("Информация о слотах отсутвует.");
  } else {
    ctx.reply(slotDocs.map((s) => s.info).join("\n"));
  }
});

bot.hears("/help", (ctx) =>
  ctx.reply(
    [
      "Доступные команды:",
      "/register — заполнить данные для записи",
      "/me — мои данные и статус автозаписи",
      "/book — записаться на ближайший слот сейчас",
      "/cancel — отменить заполнение",
      "/delete — удалить мои данные",
      "/status — статус бота",
      "/slots — показать свободные слоты",
      "/help — показать это сообщение",
    ].join("\n")
  )
);

// Never let an error in one handler crash the whole process.
bot.catch((err, ctx) => {
  console.error(`Telegraf error (update ${ctx.updateType}):`, err);
});

bot.launch();

export const notifyChat = async (chatId: number, text: string) => {
  try {
    await bot.telegram.sendMessage(chatId, text);
  } catch (error) {
    console.error(`Failed to send message to chat ${chatId}:`, error);
  }
};

export const notifyChatsWithNewSlot = async (slotInfo: string) => {
  const { chats } = await connectToMongo();
  const chatDocs = await chats.find().toArray();

  for (const chat of chatDocs) {
    try {
      await bot.telegram.sendMessage(
        chat.chatId,
        `Новый слот для апостиля: ${slotInfo}`
      );
    } catch (error) {
      await chats.deleteOne({ chatId: chat.chatId });
      console.error(`Failed to send message to chat ${chat.chatId}:`, error);
    }
  }
};

export const launchBot = async () => {
  console.log("Bot launched successfully.");
};

// Enable graceful stop
process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
