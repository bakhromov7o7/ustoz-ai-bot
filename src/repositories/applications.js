const { query } = require("../db");

async function createApplication({ telegramUserId, fullName, username }) {
  const result = await query(
    `
      insert into student_applications (
        telegram_user_id,
        full_name,
        username,
        status
      )
      values ($1, $2, $3, 'pending')
      returning *
    `,
    [telegramUserId, fullName, username || null],
  );

  return result.rows[0];
}

async function getPendingApplicationByTelegramId(telegramUserId) {
  const result = await query(
    `
      select *
      from student_applications
      where telegram_user_id = $1
        and status = 'pending'
      order by id desc
      limit 1
    `,
    [telegramUserId],
  );

  return result.rows[0] || null;
}

async function getApplicationById(applicationId) {
  const result = await query(
    "select * from student_applications where id = $1 limit 1",
    [applicationId],
  );

  return result.rows[0] || null;
}

async function approveApplication(applicationId, reviewedByUserId) {
  const result = await query(
    `
      update student_applications
      set
        status = 'approved',
        reviewed_by_user_id = $2,
        reviewed_at = now()
      where id = $1
        and status = 'pending'
      returning *
    `,
    [applicationId, reviewedByUserId],
  );

  return result.rows[0] || null;
}

async function rejectApplication(applicationId, reviewedByUserId) {
  const result = await query(
    `
      update student_applications
      set
        status = 'rejected',
        reviewed_by_user_id = $2,
        reviewed_at = now()
      where id = $1
        and status = 'pending'
      returning *
    `,
    [applicationId, reviewedByUserId],
  );

  return result.rows[0] || null;
}

async function listPendingApplications() {
  const result = await query(
    `
      select *
      from student_applications
      where status = 'pending'
      order by created_at asc
    `,
  );

  return result.rows;
}

module.exports = {
  approveApplication,
  createApplication,
  getApplicationById,
  getPendingApplicationByTelegramId,
  listPendingApplications,
  rejectApplication,
};
