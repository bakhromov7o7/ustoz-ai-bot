const { setPendingAction, clearPendingAction } = require("../repositories/state");
const { createManagedUser } = require("../repositories/users");
const { sendMessage } = require("../services/telegram-api");
const { parsePipeArgs, normalizeText } = require("../utils/text");
const { getRoleMenu, parseId } = require("./shared");

async function handleSuperadminTextMessage({ actor, chatId, message }) {
  const { getUserState } = require("../repositories/state");
  const state = await getUserState(actor.id);
  const normalizedText = normalizeText(message.text);

  if (normalizedText === "yordam") {
    return false; // let the caller handle it
  }

  if (normalizedText === "employee qo'shish") {
    await setPendingAction({
      userId: actor.id,
      pendingAction: "adding_employee",
    });
    await sendMessage(chatId, "1/1 Employee ma'lumotini yuboring:\ntelegram_id | ism", {
      reply_markup: getRoleMenu(actor.role),
    });
    return true;
  }

  if (state?.pending_action === "adding_employee") {
    const [telegramIdRaw, fullName] = parsePipeArgs(message.text);
    const telegramUserId = parseId(telegramIdRaw);

    if (!telegramUserId || !fullName) {
      await sendMessage(chatId, "Format: telegram_id | ism", {
        reply_markup: getRoleMenu(actor.role),
      });
      return true;
    }

    const employee = await createManagedUser({
      telegramUserId,
      fullName,
      username: null,
      role: "employee",
      createdByUserId: actor.id,
    });

    await clearPendingAction(actor.id);
    await sendMessage(
      chatId,
      `Employee qo'shildi: ${employee.full_name} (${employee.telegram_user_id})`,
      { reply_markup: getRoleMenu(actor.role) },
    );
    return true;
  }

  return false;
}

async function handleMakeEmployee({ actor, chatId, argsText }) {
  if (actor.role !== "superadmin") {
    await sendMessage(chatId, "Bu buyruq faqat superadmin uchun.");
    return;
  }

  if (!String(argsText || "").trim()) {
    await setPendingAction({
      userId: actor.id,
      pendingAction: "adding_employee",
    });
    await sendMessage(chatId, "Employee ma'lumotini yuboring:\ntelegram_id | ism", {
      reply_markup: getRoleMenu(actor.role),
    });
    return;
  }

  const [telegramIdRaw, fullName] = parsePipeArgs(argsText);
  const telegramUserId = parseId(telegramIdRaw);

  if (!telegramUserId || !fullName) {
    await sendMessage(chatId, "Format: /makeemployee <telegram_id> | <ism>");
    return;
  }

  const employee = await createManagedUser({
    telegramUserId,
    fullName,
    username: null,
    role: "employee",
    createdByUserId: actor.id,
  });

  await sendMessage(chatId, `Employee tayyor: ${employee.full_name} (${employee.telegram_user_id})`, {
    reply_markup: getRoleMenu(actor.role),
  });
}

module.exports = {
  handleMakeEmployee,
  handleSuperadminTextMessage,
};
