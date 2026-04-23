const { config } = require("../config");
const { getUserState, upsertStudentSession } = require("../repositories/state");
const { getKnowledgeChunks } = require("../repositories/materials");
const {
  createQuizAttempt,
  finalizeAttempt,
  getAttemptById,
  getAttemptSummary,
  getNextUnansweredQuestion,
  listStudentMistakes,
  markReportSent,
  saveQuestionAnswer,
} = require("../repositories/quiz");
const { sendMessage, sendChatAction } = require("../services/telegram-api");
const { generateQuiz, generateQuizRecovery, getLanguageMeta, gradeQuizAnswer } = require("../services/openai-service");
const { isUncertainAnswer } = require("../utils/text");
const {
  getRoleMenu,
  buildQuizQuestionMessage,
  buildStudentQuickActionsKeyboard,
  getPreferredLanguageCode,
} = require("./shared");
const { getStudentTopicContext } = require("./student");

async function startQuizFromActiveTopic({ actor, chatId }) {
  const { session, topic } = await getStudentTopicContext(actor);

  if (!topic) {
    await sendMessage(chatId, "Avval mavzuni tanlang. Mavzularim tugmasini bosing.", {
      reply_markup: getRoleMenu(actor.role),
    });
    return;
  }

  if (session?.state === "quiz_active" && session.active_quiz_attempt_id) {
    const currentQuestion = await getNextUnansweredQuestion(session.active_quiz_attempt_id);

    if (currentQuestion) {
      const attempt = await getAttemptById(session.active_quiz_attempt_id);
      await sendMessage(chatId, buildQuizQuestionMessage(currentQuestion, attempt.total_questions), {
        reply_markup: getRoleMenu(actor.role),
      });
      return;
    }
  }

  await startQuiz({ actor, chatId, topic, session });
}

async function startQuiz({ actor, chatId, topic, session, questionsOverride = null, introText = "" }) {
  const state = await getUserState(actor.id);
  const languageCode = getPreferredLanguageCode(state);
  let questions;

  if (Array.isArray(questionsOverride) && questionsOverride.length) {
    questions = questionsOverride.slice(0, config.quizQuestionCount);
  } else {
    const chunks = await getKnowledgeChunks(topic.id);

    try {
      await sendChatAction(chatId, "typing").catch(() => null);
      questions = await generateQuiz({
        topic,
        chunks,
        count: config.quizQuestionCount,
        languageCode,
      });
    } catch (error) {
      console.error("Quiz generation failed:", error);
      await sendMessage(chatId, "Quiz yaratishda xatolik bo'ldi. Keyinroq yana urinib ko'ring.");
      return;
    }
  }

  if (!questions.length) {
    await sendMessage(
      chatId,
      "Quiz yaratish uchun yetarli text material topilmadi. Employee avval transcript yoki text yuklasin.",
    );
    return;
  }

  const attempt = await createQuizAttempt({
    studentUserId: actor.id,
    topicId: topic.id,
    employeeUserId: topic.employee_user_id,
    questions,
  });

  await upsertStudentSession({
    studentUserId: actor.id,
    topicId: topic.id,
    state: "quiz_active",
    activeQuizAttemptId: attempt.id,
    questionCount: session?.question_count || 0,
    lastUserMessage: null,
  });

  const firstQuestion = await getNextUnansweredQuestion(attempt.id);
  await sendMessage(
    chatId,
    `${introText ? `${introText}\n\n` : ""}Quiz boshlandi. 1/${attempt.total_questions}\n\n${buildQuizQuestionMessage(firstQuestion, attempt.total_questions)}`,
    {
      reply_markup: getRoleMenu(actor.role),
    },
  );
}

async function handleQuizAnswer({ actor, chatId, topic, session, studentAnswer }) {
  const attempt = await getAttemptById(session.active_quiz_attempt_id);
  const state = await getUserState(actor.id);
  const languageCode = getPreferredLanguageCode(state);

  if (!attempt) {
    await upsertStudentSession({
      studentUserId: actor.id,
      topicId: topic.id,
      state: "asking",
      activeQuizAttemptId: null,
      questionCount: session.question_count || 0,
      lastUserMessage: studentAnswer,
    });
    await sendMessage(chatId, "Active quiz topilmadi. Qaytadan 'savollarim tugadi' deb yozing.");
    return;
  }

  const currentQuestion = await getNextUnansweredQuestion(attempt.id);

  if (!currentQuestion) {
    await finishQuiz({ actor, chatId, attemptId: attempt.id, topicId: topic.id, questionCount: session.question_count || 0 });
    return;
  }

  const uncertainAnswer = isUncertainAnswer(studentAnswer);
  let grade;
  let recoveryText = "";

  if (uncertainAnswer) {
    grade = {
      correct: false,
      feedback: getLanguageMeta(languageCode).uncertainFeedback,
    };

    try {
      await sendChatAction(chatId, "typing").catch(() => null);
      const chunks = await getKnowledgeChunks(topic.id);
      recoveryText = await generateQuizRecovery({
        topic,
        chunks,
        question: currentQuestion.question_text,
        expectedAnswer: currentQuestion.expected_answer,
        languageCode,
      });
    } catch (error) {
      console.error("Quiz recovery generation failed:", error);
      recoveryText = `${getLanguageMeta(languageCode).correctAnswerLabel}: ${currentQuestion.expected_answer}`;
    }
  } else {
    try {
      grade = await gradeQuizAnswer({
        topicTitle: topic.title,
        question: currentQuestion.question_text,
        expectedAnswer: currentQuestion.expected_answer,
        studentAnswer,
        languageCode,
      });
    } catch (error) {
      console.error("Quiz grading failed:", error);
      await sendMessage(chatId, "Javobni tekshirishda xatolik bo'ldi. Iltimos, shu javobni yana yuboring.");
      return;
    }
  }

  await saveQuestionAnswer({
    questionId: currentQuestion.id,
    studentAnswer,
    isCorrect: grade.correct,
    feedbackText: [grade.feedback, recoveryText].filter(Boolean).join("\n\n"),
  });

  if (currentQuestion.question_order >= attempt.total_questions) {
    await sendMessage(
      chatId,
      `${currentQuestion.question_order}/${attempt.total_questions} qabul qilindi.\n${grade.feedback}${recoveryText ? `\n\n${recoveryText}` : ""}`,
      {
        reply_markup: getRoleMenu(actor.role),
      },
    );
    await finishQuiz({ actor, chatId, attemptId: attempt.id, topicId: topic.id, questionCount: session.question_count || 0 });
    return;
  }

  const nextQuestion = await getNextUnansweredQuestion(attempt.id);

  if (!nextQuestion) {
    await sendMessage(
      chatId,
      `${currentQuestion.question_order}/${attempt.total_questions} qabul qilindi.\n${grade.feedback}${recoveryText ? `\n\n${recoveryText}` : ""}`,
      {
        reply_markup: getRoleMenu(actor.role),
      },
    );
    await finishQuiz({ actor, chatId, attemptId: attempt.id, topicId: topic.id, questionCount: session.question_count || 0 });
    return;
  }

  await sendMessage(
    chatId,
    `${currentQuestion.question_order}/${attempt.total_questions} qabul qilindi.\n${grade.feedback}${recoveryText ? `\n\n${recoveryText}` : ""}\n\nKeyingi savol:\n${buildQuizQuestionMessage(nextQuestion, attempt.total_questions)}`,
    {
      reply_markup: getRoleMenu(actor.role),
    },
  );
}

async function finishQuiz({ actor, chatId, attemptId, topicId, questionCount }) {
  const finalized = await finalizeAttempt(attemptId);
  const summary = await getAttemptSummary(attemptId);

  await upsertStudentSession({
    studentUserId: actor.id,
    topicId,
    state: "asking",
    activeQuizAttemptId: null,
    questionCount,
    lastUserMessage: null,
  });

  if (!summary.attempt) {
    await sendMessage(chatId, "Quiz tugadi, lekin summary topilmadi.");
    return;
  }

  await sendMessage(
    chatId,
    `Test yakunlandi. Natija: ${finalized.correct_answers} / ${finalized.total_questions} to'g'ri.\nXohlasangiz Xatolarim tugmasi orqali xatolarni ko'rib, qayta mashq qilishingiz mumkin.`,
    {
      reply_markup: buildStudentQuickActionsKeyboard(),
    },
  );

  const employeeChatId = summary.attempt.employee_telegram_user_id;
  const mistakes = summary.questions
    .filter((item) => item.is_correct === false)
    .map((item) => `${item.question_order}. ${item.question_text}\nJavob: ${item.student_answer || "-"}`)
    .join("\n\n");

  const reportText = [
    "Student test natijasi",
    `Student: ${summary.attempt.student_full_name}`,
    `Mavzu: ${summary.attempt.topic_title}`,
    `Natija: ${summary.attempt.correct_answers} / ${summary.attempt.total_questions}`,
    summary.attempt.finished_at ? `Tugagan vaqti: ${new Date(summary.attempt.finished_at).toISOString()}` : "",
    mistakes ? `Xato javoblar:\n${mistakes}` : "Barcha javoblar to'g'ri.",
  ]
    .filter(Boolean)
    .join("\n");

  try {
    await sendMessage(employeeChatId, reportText);
    await markReportSent(attemptId);
  } catch (error) {
    console.error("Employee report sending failed:", error);
    await sendMessage(
      chatId,
      "Natija saqlandi, lekin employee ga yuborib bo'lmadi. Employee botni avval start qilgan bo'lishi kerak.",
    );
  }
}

async function startMistakePractice({ actor, chatId }) {
  const { session, topic } = await getStudentTopicContext(actor);

  if (!topic) {
    await sendMessage(chatId, "Avval mavzuni tanlang. Mavzularim tugmasini bosing.", {
      reply_markup: getRoleMenu(actor.role),
    });
    return;
  }

  const mistakes = await listStudentMistakes({
    studentUserId: actor.id,
    topicId: topic.id,
    limit: config.quizQuestionCount,
  });

  if (!mistakes.length) {
    await sendMessage(chatId, "Bu mavzu bo'yicha qayta mashq qiladigan xatolar topilmadi.", {
      reply_markup: buildStudentQuickActionsKeyboard(),
    });
    return;
  }

  await startQuiz({
    actor,
    chatId,
    topic,
    session,
    questionsOverride: mistakes.map((item) => ({
      question: item.question_text,
      answer: item.expected_answer || "",
    })),
    introText: "Oldingi xatolar bo'yicha qayta mashq boshlandi.",
  });
}

module.exports = {
  finishQuiz,
  handleQuizAnswer,
  startMistakePractice,
  startQuiz,
  startQuizFromActiveTopic,
};
