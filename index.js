// Local / long-running server entry. On Vercel, api/index.js is used instead.
const app = require('./app');
const { connectDB } = require('./lib/db');

const PORT = process.env.PORT || 3000;

connectDB().catch((err) => console.error('MongoDB connection error:', err.message));
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
