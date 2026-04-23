const {
  createApplication,
  getPendingApplicationByTelegramId,
  getApplicationById,
  approveApplication,
  rejectApplication,
} = require("../repositories/applications");
const {
  createManagedUser,
  listAllEmployeesAndSuperadmins,
} = require("../repositories/users");
const { sendMessage, answerCallbackQuery } = require("../services/telegram-api");
const { buildTelegramDisplayName } = require("../utils/text");
const { GUEST_MENU, getRoleMenu } = require("./shared");

async function handleApplicationSubmit({ from, chatId }) {
  const existing = await getPendingApplicationByTelegramId(from.id);

  if (existing) {
    await sendMessage(
      chatId,
      "Sizning arizangiz allaqachon yuborilgan va ko'rib chiqilmoqda. Iltimos, kuting.",
      { reply_markup: GUEST_MENU },
    );
    return;
  }

  const fullName = buildTelegramDisplayName(from);
  const application = await createApplication({
    telegramUserId: from.id,
    fullName,
    username: from.username || null,
  });

  await sendMessage(
    chatId,
    `✅ Arizangiz qabul qilindi!\n\nIsm: ${fullName}\n\nEmployee tasdiqlashini kuting. Sizga xabar yuboriladi.`,
    { reply_markup: GUEST_MENU },
  );

  // Notify all employees and superadmins
  const admins = await listAllEmployeesAndSuperadmins();
  const notifiedIds = new Set();

  // Add superadmin from config if available
  if (config.superadminTelegramId) {
    notifiedIds.add(String(config.superadminTelegramId));
  }

  // Add all admins from DB
  for (const admin of admins) {
    if (admin.telegram_user_id) {
      notifiedIds.add(String(admin.telegram_user_id));
    }
  }

  console.log(`[application] Notifying ${notifiedIds.size} admins about new application from ${fullName}`);

  for (const adminId of notifiedIds) {
    try {
      await sendMessage(
        adminId,
        `📝 Yangi ariza!\n\nIsm: ${fullName}\nUsername: ${from.username ? `@${from.username}` : "—"}\nTelegram ID: ${from.id}`,
        {
          reply_markup: {
            inline_keyboard: [
              [
                { text: "✅ Qabul qilish", callback_data: `approve_app:${application.id}` },
                { text: "❌ Rad etish", callback_data: `reject_app:${application.id}` },
              ],
            ],
          },
        },
      );
    } catch (error) {
      console.error(`[application] Failed to notify admin ${adminId}:`, error.message);
    }
  }
}

async function handleApproveApplication({ callbackQuery, actor, applicationId }) {
  const chatId = callbackQuery.message.chat.id;
  const application = await getApplicationById(applicationId);

  if (!application) {
    await answerCallbackQuery(callbackQuery.id, "Ariza topilmadi.");
    return;
  }

  if (application.status !== "pending") {
    await answerCallbackQuery(callbackQuery.id, `Bu ariza allaqachon ko'rib chiqilgan: ${application.status}`);
    return;
  }

  const approved = await approveApplication(applicationId, actor.id);

  if (!approved) {
    await answerCallbackQuery(callbackQuery.id, "Arizani tasdiqlashda xatolik.");
    return;
  }

  // Create the student user
  const student = await createManagedUser({
    telegramUserId: approved.telegram_user_id,
    fullName: approved.full_name,
    username: approved.username,
    role: "student",
    createdByUserId: actor.id,
  });

  await answerCallbackQuery(callbackQuery.id, "Ariza tasdiqlandi!");
  await sendMessage(
    chatId,
    `✅ ${approved.full_name} student sifatida qo'shildi.`,
    { reply_markup: getRoleMenu(actor.role) },
  );

  // Notify the student
  try {
    await sendMessage(
      approved.telegram_user_id,
      `🎉 Arizangiz tasdiqlandi!\n\nSiz endi student sifatida botdan foydalanishingiz mumkin.\n/start tugmasini bosing.`,
    );
  } catch (error) {
    console.error("Failed to notify approved student:", error);
  }
}

async function handleRejectApplication({ callbackQuery, actor, applicationId }) {
  const chatId = callbackQuery.message.chat.id;
  const application = await getApplicationById(applicationId);

  if (!application) {
    await answerCallbackQuery(callbackQuery.id, "Ariza topilmadi.");
    return;
  }

  if (application.status !== "pending") {
    await answerCallbackQuery(callbackQuery.id, `Bu ariza allaqachon ko'rib chiqilgan: ${application.status}`);
    return;
  }

  await rejectApplication(applicationId, actor.id);
  await answerCallbackQuery(callbackQuery.id, "Ariza rad etildi.");
  await sendMessage(
    chatId,
    `❌ ${application.full_name} ning arizasi rad etildi.`,
    { reply_markup: getRoleMenu(actor.role) },
  );

  // Notify the rejected user
  try {
    await sendMessage(
      application.telegram_user_id,
      "Arizangiz rad etildi. Agar savolingiz bo'lsa, admin bilan bog'laning.",
    );
  } catch (error) {
    console.error("Failed to notify rejected applicant:", error);
  }
}

async function handleGuestStart({ from, chatId }) {
  const pending = await getPendingApplicationByTelegramId(from.id);

  if (pending) {
    await sendMessage(
      chatId,
      `Assalomu alaykum! Sizning arizangiz hali ko'rib chiqilmoqda.\n\nKuting, employee tasdiqlashi bilan sizga xabar keladi.`,
      { reply_markup: GUEST_MENU },
    );
    return;
  }

  await sendMessage(
    chatId,
    `Assalomu alaykum! Ustoz AI botiga xush kelibsiz! 🎓\n\nBotdan foydalanish uchun ariza yuboring.\nEmployee arizangizni ko'rib chiqib, tasdiqlaydi.`,
    { reply_markup: GUEST_MENU },
  );
}

module.exports = {
  handleApplicationSubmit,
  handleApproveApplication,
  handleGuestStart,
  handleRejectApplication,
};
