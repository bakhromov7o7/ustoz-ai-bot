const { getUserState, setActiveTopic, clearPendingAction, setPendingAction, setPreferredLanguage } = require("../repositories/state");
const { getTopicByIdForEmployee } = require("../repositories/topics");
const { sendMessage, answerCallbackQuery } = require("../services/telegram-api");
const { getLanguageMeta } = require("../services/openai-service");
const { getRoleMenu, parseId, getPreferredLanguageCode } = require("./shared");
const { handleApproveApplication, handleRejectApplication } = require("./application");
const { selectTopicForStudent, reexplainLastStudentQuestion, sendTopicSummary, showStudentMistakes } = require("./student");
const { assignActiveTopicToStudent } = require("./employee");
const { startQuizFromActiveTopic, startMistakePractice } = require("./quiz");

async function handleCallbackQuery({ callbackQuery, actor, botInstance }) {
  const [action, rawId] = String(callbackQuery.data || "").split(":");
  const topicId = parseId(rawId);
  const chatId = callbackQuery.message.chat.id;

  // ── Application callbacks ──
  if (action === "approve_app" && topicId) {
    await handleApproveApplication({ callbackQuery, actor, applicationId: topicId });
    return;
  }

  if (action === "reject_app" && topicId) {
    await handleRejectApplication({ callbackQuery, actor, applicationId: topicId });
    return;
  }

  // ── Employee topic callbacks ──
  if (action === "employee_use_topic" && topicId) {
    const topic = await getTopicByIdForEmployee(topicId, actor.id);

    if (!topic) {
      await answerCallbackQuery(callbackQuery.id, "Topic topilmadi.");
      return;
    }

    await setActiveTopic(actor.id, topic.id);
    await clearPendingAction(actor.id);
    await answerCallbackQuery(callbackQuery.id, "Aktiv qilindi.");
    await sendMessage(
      chatId,
      `Aktiv mavzu: #${topic.id} - ${topic.title}\nEndi text yoki video'ni oddiy yuboravering.`,
      { reply_markup: getRoleMenu(actor.role) },
    );
    return;
  }

  if (action === "del_topic" && topicId) {
    await setPendingAction({
      userId: actor.id,
      pendingAction: "confirm_delete_topic",
      pendingTopicId: topicId,
    });
    await answerCallbackQuery(callbackQuery.id);
    await sendMessage(
      chatId,
      `Mavzuni haqiqatdan o'chirasizmi?\n(Tasdiqlash uchun 'ha' deb yozing, bekor qilish uchun 'Bekor qilish' tugmasini bosing)`,
      { reply_markup: getRoleMenu(actor.role) },
    );
    return;
  }

  if (action === "topic_ready") {
    await answerCallbackQuery(callbackQuery.id, "Mavzu to'liq tayyor.");
    await sendMessage(
      chatId,
      "Mavzu yakunlandi! Endi uni o'quvchilarga ko'rinadi va bemalol foydalanish mumkin.",
      { reply_markup: getRoleMenu(actor.role) }
    );
    return;
  }

  if (action === "edit_topic" && topicId) {
    await setPendingAction({
      userId: actor.id,
      pendingAction: "editing_topic_title",
      pendingTopicId: topicId,
    });
    await answerCallbackQuery(callbackQuery.id);
    await sendMessage(
      chatId,
      `Mavzuning yangi nomini yuboring:`,
      { reply_markup: getRoleMenu(actor.role) },
    );
    return;
  }

  // ── Student topic callbacks ──
  if (action === "student_select_topic" && topicId) {
    await answerCallbackQuery(callbackQuery.id, "Mavzu tanlandi.");
    await selectTopicForStudent({
      actor,
      chatId,
      topicId,
    });
    return;
  }

  // ── Language callbacks ──
  if (action === "set_lang" && rawId) {
    const languageCode = String(rawId).toLowerCase();

    if (!["uz", "ru", "en"].includes(languageCode)) {
      await answerCallbackQuery(callbackQuery.id, "Til topilmadi.");
      return;
    }

    await setPreferredLanguage(actor.id, languageCode);
    const label = getLanguageMeta(languageCode).label;
    await answerCallbackQuery(callbackQuery.id, label);
    await sendMessage(
      chatId,
      `Tushuntirish tili saqlandi: ${label}`,
      { reply_markup: getRoleMenu(actor.role) },
    );
    return;
  }

  // ── Student assign callback ──
  if (action === "assign_student" && topicId) {
    await answerCallbackQuery(callbackQuery.id, "Student biriktirilmoqda.");
    await assignActiveTopicToStudent({
      actor,
      chatId,
      studentUserId: topicId,
    });
    return;
  }

  // ── Reexplain callbacks ──
  if (action === "reexplain_last" && rawId) {
    const languageCode = String(rawId).toLowerCase();

    if (!["uz", "ru", "en"].includes(languageCode)) {
      await answerCallbackQuery(callbackQuery.id, "Til topilmadi.");
      return;
    }

    await setPreferredLanguage(actor.id, languageCode);
    await answerCallbackQuery(callbackQuery.id, `Tilda: ${getLanguageMeta(languageCode).label}`);
    await reexplainLastStudentQuestion({
      actor,
      chatId,
      languageCode,
    });
    return;
  }

  if (action === "restyle_last" && rawId) {
    const mode = String(rawId).toLowerCase();

    if (!["simple", "example"].includes(mode)) {
      await answerCallbackQuery(callbackQuery.id, "Rejim topilmadi.");
      return;
    }

    await answerCallbackQuery(callbackQuery.id, mode === "simple" ? "Soddalashtiraman." : "Misol bilan tushuntiraman.");
    const state = await getUserState(actor.id);
    await reexplainLastStudentQuestion({
      actor,
      chatId,
      languageCode: getPreferredLanguageCode(state),
      teachingMode: mode,
    });
    return;
  }

  // ── Student quick actions ──
  if (action === "student_topic_summary") {
    await answerCallbackQuery(callbackQuery.id, "Qisqacha tushuntiraman.");
    await sendTopicSummary({ actor, chatId });
    return;
  }

  if (action === "student_quiz_start") {
    await answerCallbackQuery(callbackQuery.id, "Test boshlanmoqda.");
    await startQuizFromActiveTopic({ actor, chatId });
    return;
  }

  if (action === "student_show_mistakes") {
    await answerCallbackQuery(callbackQuery.id, "Xatolar ko'rsatilmoqda.");
    await showStudentMistakes({ actor, chatId });
    return;
  }

  if (action === "student_retry_mistakes") {
    await answerCallbackQuery(callbackQuery.id, "Xatolar bo'yicha mashq boshlanmoqda.");
    await startMistakePractice({ actor, chatId });
    return;
  }

  await answerCallbackQuery(callbackQuery.id, "Noma'lum action.");
}

module.exports = {
  handleCallbackQuery,
};
