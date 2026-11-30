// Generates public/samples/BasilBrass_Demo_Capacity.xlsx: a TEST file with a tight venue so capacity,
// VIP priority and waitlist behaviour can be exercised in the simulator. Not real guests.
import ExcelJS from "exceljs";
const wb = new ExcelJS.Workbook();
const g = wb.addWorksheet("Guests");
g.addRow(["guest_id", "name", "email", "vip"]);
const rows = [
  ["G001", "Aarav Mehta", "aarav@example.com", "Yes"],
  ["G002", "Diya Kulkarni", "diya@example.com", "No"],
  ["G003", "Rohan Iyer", "rohan@example.com", "No"],
  ["G004", "Sana Qureshi", "sana@example.com", "Yes"],
  ["G005", "Kabir Singh", "kabir@example.com", "No"],
  ["G006", "Meera Nair", "meera@example.com", "No"],
  ["G007", "Vikram Rao", "vikram@example.com", "No"],
  ["G008", "Ishita Das", "ishita@example.com", "Yes"],
  ["G009", "Arjun Pillai", "arjun@example.com", "No"],
  ["G010", "Tara Bose", "tara@example.com", "No"],
  ["G011", "Neel Shah", "neel@example.com", "No"],
  ["G012", "Anaya Joshi", "anaya@example.com", "No"],
];
rows.forEach((r) => g.addRow(r));
const e = wb.addWorksheet("Event");
e.addRow(["event_id", "event_name", "venue_capacity", "host_email", "reminder_gap_minutes", "rsvp_window_minutes"]);
e.addRow(["EV-DEMO", "DEMO Capacity Test Dinner", 10, "host@example.com", 15, 45]);
await wb.xlsx.writeFile("public/samples/BasilBrass_Demo_Capacity.xlsx");
console.log("written");
