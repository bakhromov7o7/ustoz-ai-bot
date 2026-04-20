const { pool } = require("../db");

async function run() {
  try {
    console.log("Bazada mavjud barcha ma'lumotlarni tozalash boshlandi...");
    
    // TRUNCATE TABLE ... RESTART IDENTITY CASCADE
    // CASCADE orqali bog'langan barcha jadvallardagi ma'lumotlar tozalanadi
    // RESTART IDENTITY orqali ID lar (masalan 1, 2, 3) boshidan boshlanadi
    await pool.query(`
      TRUNCATE TABLE 
        notification_logs,
        quiz_questions,
        quiz_attempts,
        student_sessions,
        knowledge_chunks,
        topic_materials,
        user_states,
        student_topic_access,
        topics,
        users 
      RESTART IDENTITY CASCADE;
    `);
    
    console.log("Bazada ma'lumotlar muvaffaqiyatli tozalandi!");
  } catch (error) {
    console.error("Ma'lumotlarni tozalashda xatolik yuz berdi:", error);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

run();
