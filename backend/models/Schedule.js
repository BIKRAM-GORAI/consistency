const mongoose = require('mongoose');
const { Schema } = mongoose;

const ScheduleTaskSchema = new mongoose.Schema({
  title: {
    type: String,
    required: true,
    trim: true,
    maxlength: 200,
  },
});

const ScheduleCategorySchema = new mongoose.Schema({
  name: {
    type: String,
    required: true,
    trim: true,
    maxlength: 80,
  },
  tasks: [ScheduleTaskSchema],
});

const ScheduleSchema = new mongoose.Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    categories: {
      type: [ScheduleCategorySchema],
      default: [],
    },
    recurrenceType: {
      type: String,
      enum: ['daily', 'weekdays', 'monthly_dates'],
      required: true,
    },
    // 0 = Sunday .. 6 = Saturday
    weekdays: {
      type: [Number],
      default: [],
    },
    // 1..31 (repeats every month on these day numbers)
    monthlyDates: {
      type: [Number],
      default: [],
    },
    startDate: {
      type: String,
      required: true,
    },
    status: {
      type: String,
      enum: ['active', 'paused_inactive', 'paused_manual'],
      default: 'active',
    },
    consecutiveMisses: {
      type: Number,
      default: 0,
    },
    lastEvaluatedMissDate: {
      type: String,
      default: '',
    },
    lastGeneratedDate: {
      type: String,
      default: '',
    },
    lastGeneratedDayId: {
      type: Schema.Types.ObjectId,
      ref: 'Day',
      default: null,
    },
  },
  { timestamps: true }
);

ScheduleSchema.index({ userId: 1, status: 1 });

module.exports = mongoose.model('Schedule', ScheduleSchema);
