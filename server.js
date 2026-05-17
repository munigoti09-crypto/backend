require('dotenv').config(); // Load environment variables from .env file
const express = require('express');
const cors = require('cors');
const cron = require('node-cron');
const nodemailer = require('nodemailer');

const app = express();

// Set up Nodemailer transporter (The "postman" that actually sends the email)
const transporter = nodemailer.createTransport({
    service: 'gmail', // You can use other services like 'yahoo', 'outlook', etc.
    auth: {
        user: process.env.EMAIL_USER, // Gets this from the .env file
        pass: process.env.EMAIL_PASS  // Gets this from the .env file
    }
});

// Middleware
// cors() allows requests from external domains (like your React app on port 3000)
app.use(cors()); 

// express.json() lets our app read JSON data sent in request bodies
app.use(express.json()); 

const PORT = 5000;

// In-memory storage for our schedules. In a real app, this would be a database like MongoDB or PostgreSQL.
const schedules = [];

// Endpoint to receive schedule data from React
app.post(['/', '/api/schedule'], (req, res) => {
    const { time, email, message } = req.body;

    // 1. Validate the incoming data
    if (!time || !email || !message) {
        return res.status(400).json({ error: 'Please provide time, email, and message' });
    }

    // 2. Create the schedule object
    const newSchedule = {
        id: Date.now().toString(),
        time, // expected format e.g., '14:30'
        email, 
        message, 
        isSent: false // Tracks if reminder has been mailed yet
    };

    // 3. Save it to our array
    schedules.push(newSchedule);
    console.log('New schedule added:', newSchedule);

    // 4. Send success response to React
    res.status(201).json({ success: true, message: 'Schedule added successfully!' });
});

// A simple test route to ensure the server is working
app.get('/api/status', (req, res) => {
    res.json({ message: 'Backend is up and running smoothly!' });
});

// --- CRON JOB: Scheduler that runs every minute ---
// '* * * * *' means "run every minute"
cron.schedule('* * * * *', () => {
    const now = new Date();
    // Format current time as HH:mm (e.g., 09:05 or 14:30) to match what React sends
    const currentHours = String(now.getHours()).padStart(2, '0');
    const currentMinutes = String(now.getMinutes()).padStart(2, '0');
    const currentTime = `${currentHours}:${currentMinutes}`;
    
    schedules.forEach(schedule => {
        // Check if the scheduled time matches right now AND we haven't sent it yet
        if (schedule.time === currentTime && !schedule.isSent) {
            console.log(`⏰ Time match! Sending a reminder to ${schedule.email} for: "${schedule.message}"`);
            
            // Mark it as sent to avoid sending multiple emails for the same schedule
            schedule.isSent = true;
            
            // 1. Prepare the email content
            const mailOptions = {
                from: process.env.EMAIL_USER,
                to: schedule.email,
                subject: 'Reminder from your Schedule Planner!',
                text: `Hello! This is your scheduled reminder:\n\nTime: ${schedule.time}\nTask/Message: ${schedule.message}\n\nHave a productive day!`
            };

            // 2. Send the actual email
            transporter.sendMail(mailOptions, (error, info) => {
                if (error) {
                    console.log('Error sending email:', error);
                } else {
                    console.log('Email sent successfully!', info.response);
                }
            });
        }
    });
});

// Start the server
app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});
