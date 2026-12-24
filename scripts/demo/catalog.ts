/**
 * CLQ-20: the demo generator's synthetic vocabulary. Every value here is invented: common Indian given names and
 * surnames combined at random, generic street and society names in real cities, and textbook General Physician
 * presentations. No row is copied from any real record. Phones come only from the synthetic range the messaging guard
 * refuses (`lib/messaging/synthetic-numbers.ts`); emails only from the reserved `.test` TLD (RFC 2606).
 */

export const MALE_FIRST = [
  "Aarav", "Abhishek", "Aditya", "Ajay", "Akash", "Amit", "Anand", "Anil", "Arjun", "Ashok", "Bharat", "Chetan",
  "Deepak", "Dev", "Dinesh", "Ganesh", "Gaurav", "Harish", "Hemant", "Jatin", "Kiran", "Krishna", "Kunal", "Mahesh",
  "Manoj", "Mohan", "Mukesh", "Nikhil", "Nitin", "Omkar", "Pankaj", "Prakash", "Pranav", "Rahul", "Rajesh", "Rakesh",
  "Ramesh", "Ravi", "Rohan", "Sachin", "Sandeep", "Sanjay", "Santosh", "Saurabh", "Shankar", "Shivam", "Siddharth",
  "Sunil", "Suresh", "Tushar", "Uday", "Varun", "Vijay", "Vikas", "Vinod", "Vishal", "Yash", "Yogesh",
] as const;

export const FEMALE_FIRST = [
  "Aarti", "Aishwarya", "Anita", "Anjali", "Ankita", "Archana", "Asha", "Bhavna", "Deepa", "Divya", "Gauri", "Geeta",
  "Hema", "Isha", "Jyoti", "Kavita", "Kavya", "Lata", "Madhuri", "Manisha", "Meena", "Meera", "Neha", "Nisha",
  "Pallavi", "Pooja", "Prachi", "Priya", "Radha", "Rashmi", "Rekha", "Ritu", "Rupali", "Sangeeta", "Sapna", "Seema",
  "Shalini", "Shilpa", "Shruti", "Smita", "Sneha", "Sonal", "Sunita", "Swati", "Tanvi", "Uma", "Usha", "Vaishali",
  "Varsha", "Vidya",
] as const;

export const SURNAMES = [
  "Agarwal", "Bhat", "Bhosale", "Chavan", "Deshmukh", "Deshpande", "Gaikwad", "Ghosh", "Gupta", "Iyer", "Jadhav",
  "Joshi", "Kadam", "Kamat", "Kulkarni", "Kumar", "Mehta", "Menon", "Mishra", "Nair", "Naik", "Pandey", "Patel",
  "Patil", "Pawar", "Pillai", "Rao", "Reddy", "Sawant", "Shah", "Sharma", "Shetty", "Shinde", "Singh", "Sinha",
  "Srivastava", "Thakur", "Trivedi", "Verma", "Yadav",
] as const;

export interface Locality {
  area: string;
  city: string;
  state: string;
  /** A pincode of the city's range (synthetic pairing: no address in the dataset is a real one). */
  pincode: string;
}

export const STREETS = [
  "MG Road", "Station Road", "Gandhi Nagar", "Shivaji Chowk", "Nehru Path", "Tilak Road", "Lake View Lane",
  "Temple Street", "Market Road", "Park Avenue", "College Road", "Ring Road",
] as const;

export const SOCIETIES = [
  "Shanti Apartments", "Sai Residency", "Ganga Heights", "Krishna Kunj", "Om Sai Society", "Green Park",
  "Sunrise Towers", "Laxmi Niwas", "Vrindavan Society", "Silver Oak", "Anand Vihar", "Gokul Dham",
] as const;

/** Patient languages the app supports (`patients.preferred_language`). */
export const LANGUAGES = [["en", 7], ["mr", 3]] as const;

/** A General Physician presentation: what the patient says, what the doctor writes, what is prescribed. */
export interface Condition {
  key: string;
  weight: number;
  chronic?: boolean;
  complaints: { symptom: string; days: [number, number]; unit?: "days" | "weeks" | "months" }[];
  /** Free text, as a doctor types it (stored as a custom diagnosis: no code is invented). */
  diagnosis: string;
  notes: string[];
  /**
   * As the app stores a line (CLQ-40): `frequency` is the dose pattern or how often ("1-0-1", "SOS", "Twice daily"; the `dosage` column, which the dose
   * builder reads as the frequency), `timing` the food relation ("After food"; the `timing` column) or null, and `instruction` the free note
   * ("10 ml in water", "Apply locally"; `special_instructions`) or null. The unit dose ("1 tablet") is not stored: the form says it.
   */
  medicines: { name: string; generic: string; form: string; frequency: string; timing: string | null; instruction: string | null; duration: string }[];
  advice: string[];
  investigations?: string[];
  /** Follow-up interval in days, and how often one is advised. */
  followUp?: { days: number; p: number };
  vitals?: Partial<{ fever: boolean; bpHigh: boolean; sugarHigh: boolean; lowSpo2: boolean }>;
  procedure?: { description: string; price: number; p: number };
}

export const CONDITIONS: readonly Condition[] = [
  {
    key: "urti",
    weight: 18,
    complaints: [{ symptom: "Sore throat", days: [2, 4] }, { symptom: "Running nose", days: [2, 5] }, { symptom: "Mild fever", days: [1, 3] }],
    diagnosis: "Acute upper respiratory tract infection",
    notes: ["Throat congested, no exudate. Chest clear.", "Pharynx mildly congested. Lungs clear bilaterally.", "Nasal congestion, throat red. No lymphadenopathy."],
    medicines: [
      { name: "Paracetamol 650 mg", generic: "Paracetamol", form: "Tablet", frequency: "1-0-1", timing: "After food", instruction: null, duration: "3 days" },
      { name: "Cetirizine 10 mg", generic: "Cetirizine", form: "Tablet", frequency: "0-0-1", timing: null, instruction: null, duration: "5 days" },
      { name: "Betadine gargle 2%", generic: "Povidone iodine", form: "Gargle", frequency: "1-1-1", timing: null, instruction: "Gargle with 10 ml in warm water", duration: "5 days" },
    ],
    advice: ["Warm saline gargles", "Plenty of warm fluids", "Rest for two days"],
    followUp: { days: 5, p: 0.2 },
    vitals: { fever: true },
  },
  {
    key: "fever",
    weight: 14,
    complaints: [{ symptom: "Fever", days: [1, 4] }, { symptom: "Body ache", days: [1, 3] }, { symptom: "Headache", days: [1, 2] }],
    diagnosis: "Acute febrile illness",
    notes: ["Febrile, no rash, no neck stiffness. CBC advised if fever persists.", "Temperature raised. Systemic examination within normal limits."],
    medicines: [
      { name: "Paracetamol 650 mg", generic: "Paracetamol", form: "Tablet", frequency: "SOS", timing: "After food", instruction: "Up to 3 a day", duration: "3 days" },
      { name: "ORS sachet", generic: "Oral rehydration salts", form: "Powder", frequency: "Sip through the day", timing: null, instruction: "1 sachet in 1 L water", duration: "3 days" },
    ],
    advice: ["Tepid sponging if temperature is above 101°F", "Return if fever persists beyond 3 days"],
    investigations: ["CBC", "Dengue NS1 antigen"],
    followUp: { days: 3, p: 0.45 },
    vitals: { fever: true },
  },
  {
    key: "gastro",
    weight: 9,
    complaints: [{ symptom: "Loose motions", days: [1, 2] }, { symptom: "Abdominal cramps", days: [1, 2] }],
    diagnosis: "Acute gastroenteritis",
    notes: ["Mild dehydration. Abdomen soft, non-tender. Bowel sounds increased.", "No blood in stools. Abdomen soft."],
    medicines: [
      { name: "ORS sachet", generic: "Oral rehydration salts", form: "Powder", frequency: "SOS", timing: null, instruction: "1 sachet in 1 L water, after every loose stool", duration: "3 days" },
      { name: "Ondansetron 4 mg", generic: "Ondansetron", form: "Tablet", frequency: "SOS", timing: "Before food", instruction: "For vomiting", duration: "2 days" },
      { name: "Racecadotril 100 mg", generic: "Racecadotril", form: "Capsule", frequency: "1-1-1", timing: null, instruction: null, duration: "3 days" },
    ],
    advice: ["Light home food, avoid outside food", "Plenty of fluids"],
    followUp: { days: 3, p: 0.25 },
  },
  {
    key: "htn",
    weight: 12,
    chronic: true,
    complaints: [{ symptom: "Routine BP review", days: [1, 1] }, { symptom: "Occasional headache", days: [1, 3], unit: "weeks" }],
    diagnosis: "Essential hypertension",
    notes: ["BP controlled on current dose. Continue medication.", "BP slightly above target. Salt restriction reinforced.", "Compliant with medication. No chest pain or breathlessness."],
    medicines: [
      { name: "Amlodipine 5 mg", generic: "Amlodipine", form: "Tablet", frequency: "1-0-0", timing: null, instruction: null, duration: "30 days" },
      { name: "Telmisartan 40 mg", generic: "Telmisartan", form: "Tablet", frequency: "1-0-0", timing: null, instruction: null, duration: "30 days" },
    ],
    advice: ["Low-salt diet", "30 minutes brisk walk daily", "Check BP twice a week"],
    investigations: ["Serum creatinine", "Lipid profile"],
    followUp: { days: 30, p: 0.85 },
    vitals: { bpHigh: true },
  },
  {
    key: "dm",
    weight: 11,
    chronic: true,
    complaints: [{ symptom: "Diabetes review", days: [1, 1] }, { symptom: "Increased thirst", days: [1, 2], unit: "weeks" }],
    diagnosis: "Type 2 diabetes mellitus",
    notes: ["Sugars reasonably controlled. Foot examination normal.", "Fasting sugar high. Diet counselling done, dose adjusted.", "No hypoglycaemic episodes. Continue current regimen."],
    medicines: [
      { name: "Metformin 500 mg", generic: "Metformin", form: "Tablet", frequency: "1-0-1", timing: "After food", instruction: null, duration: "30 days" },
      { name: "Glimepiride 1 mg", generic: "Glimepiride", form: "Tablet", frequency: "1-0-0", timing: "Before food", instruction: null, duration: "30 days" },
    ],
    advice: ["Avoid sweets and sugary drinks", "Regular walk after meals", "Foot care daily"],
    investigations: ["HbA1c", "Fasting blood sugar", "Urine routine"],
    followUp: { days: 30, p: 0.85 },
    vitals: { sugarHigh: true },
    procedure: { description: "Random blood sugar (glucometer)", price: 80, p: 0.6 },
  },
  {
    key: "backpain",
    weight: 7,
    complaints: [{ symptom: "Low back pain", days: [3, 10] }],
    diagnosis: "Low back pain",
    notes: ["Paraspinal tenderness. SLR negative. No neurological deficit.", "Mechanical back pain, no red flags."],
    medicines: [
      { name: "Aceclofenac 100 mg", generic: "Aceclofenac", form: "Tablet", frequency: "1-0-1", timing: "After food", instruction: null, duration: "5 days" },
      { name: "Pantoprazole 40 mg", generic: "Pantoprazole", form: "Tablet", frequency: "1-0-0", timing: "Before food", instruction: null, duration: "5 days" },
      { name: "Diclofenac gel", generic: "Diclofenac", form: "Gel", frequency: "Twice daily", timing: null, instruction: "Apply locally", duration: "7 days" },
    ],
    advice: ["Avoid lifting heavy weights", "Hot fomentation", "Back strengthening exercises after pain settles"],
    followUp: { days: 7, p: 0.3 },
  },
  {
    key: "gerd",
    weight: 6,
    complaints: [{ symptom: "Acidity and heartburn", days: [1, 3], unit: "weeks" }],
    diagnosis: "Gastro-oesophageal reflux disease",
    notes: ["Epigastric tenderness mild. No alarm features.", "Symptoms worse after late meals."],
    medicines: [
      { name: "Pantoprazole 40 mg", generic: "Pantoprazole", form: "Tablet", frequency: "1-0-0", timing: "Before food", instruction: null, duration: "14 days" },
      { name: "Antacid syrup", generic: "Magaldrate + simethicone", form: "Syrup", frequency: "1-1-1", timing: "After food", instruction: "10 ml", duration: "7 days" },
    ],
    advice: ["Early dinner, avoid lying down after meals", "Avoid spicy and oily food", "Reduce tea and coffee"],
    followUp: { days: 14, p: 0.3 },
  },
  {
    key: "uti",
    weight: 4,
    complaints: [{ symptom: "Burning micturition", days: [2, 4] }, { symptom: "Increased frequency", days: [2, 4] }],
    diagnosis: "Urinary tract infection",
    notes: ["Suprapubic tenderness. No flank pain.", "Afebrile. Urine routine advised."],
    medicines: [
      { name: "Nitrofurantoin 100 mg", generic: "Nitrofurantoin", form: "Capsule", frequency: "1-0-1", timing: "After food", instruction: null, duration: "5 days" },
      { name: "Alkaliser syrup", generic: "Disodium hydrogen citrate", form: "Syrup", frequency: "1-1-1", timing: null, instruction: "10 ml in a glass of water", duration: "5 days" },
    ],
    advice: ["Drink 3 litres of water daily"],
    investigations: ["Urine routine and microscopy"],
    followUp: { days: 5, p: 0.4 },
  },
  {
    key: "allergy",
    weight: 4,
    complaints: [{ symptom: "Itchy rash", days: [1, 5] }],
    diagnosis: "Urticaria",
    notes: ["Wheals over trunk and arms. No angioedema.", "Likely food trigger. No breathing difficulty."],
    medicines: [
      { name: "Levocetirizine 5 mg", generic: "Levocetirizine", form: "Tablet", frequency: "0-0-1", timing: null, instruction: null, duration: "7 days" },
      { name: "Calamine lotion", generic: "Calamine", form: "Lotion", frequency: "Twice daily", timing: null, instruction: "Apply locally", duration: "7 days" },
    ],
    advice: ["Avoid the suspected trigger", "Cotton clothing"],
    followUp: { days: 7, p: 0.15 },
  },
  {
    key: "asthma",
    weight: 3,
    chronic: true,
    complaints: [{ symptom: "Cough with wheeze", days: [2, 6] }, { symptom: "Breathlessness on exertion", days: [2, 5] }],
    diagnosis: "Asthma",
    notes: ["Bilateral wheeze. Nebulisation given, improved.", "Mild exacerbation. Inhaler technique reviewed."],
    medicines: [
      { name: "Budesonide + formoterol inhaler", generic: "Budesonide + formoterol", form: "Inhaler", frequency: "1-0-1", timing: null, instruction: "2 puffs each time; rinse mouth after use", duration: "30 days" },
      { name: "Montelukast 10 mg", generic: "Montelukast", form: "Tablet", frequency: "0-0-1", timing: null, instruction: null, duration: "14 days" },
    ],
    advice: ["Avoid dust and smoke", "Rinse mouth after inhaler use"],
    followUp: { days: 14, p: 0.6 },
    vitals: { lowSpo2: true },
    procedure: { description: "Nebulisation", price: 200, p: 0.5 },
  },
  {
    key: "wound",
    weight: 3,
    complaints: [{ symptom: "Cut injury on hand", days: [1, 1] }],
    diagnosis: "Superficial laceration",
    notes: ["Clean superficial wound, dressing done. Tetanus toxoid given.", "Wound cleaned and dressed. No foreign body."],
    medicines: [
      { name: "Amoxicillin + clavulanate 625 mg", generic: "Amoxicillin + clavulanic acid", form: "Tablet", frequency: "1-0-1", timing: "After food", instruction: null, duration: "5 days" },
      { name: "Paracetamol 650 mg", generic: "Paracetamol", form: "Tablet", frequency: "SOS", timing: null, instruction: null, duration: "3 days" },
    ],
    advice: ["Keep the dressing dry", "Return for dressing change"],
    followUp: { days: 3, p: 0.7 },
    procedure: { description: "Wound dressing", price: 150, p: 1 },
  },
  {
    key: "checkup",
    weight: 5,
    complaints: [{ symptom: "General health check-up", days: [1, 1] }],
    diagnosis: "General medical examination",
    notes: ["No complaints. Routine examination normal. Annual blood tests advised.", "Healthy adult. Lifestyle advice given."],
    medicines: [{ name: "Vitamin D3 60,000 IU", generic: "Cholecalciferol", form: "Capsule", frequency: "Once a week", timing: "After food", instruction: null, duration: "8 weeks" }],
    advice: ["Balanced diet and regular exercise", "Annual check-up"],
    investigations: ["CBC", "Fasting blood sugar", "Lipid profile", "TSH"],
    followUp: { days: 14, p: 0.35 },
  },
];

/** What follow-up visits are booked as. */
export const FOLLOW_UP_REASON = "Follow-up";

/** Payment methods with their share at a typical small Indian clinic. */
export const PAYMENT_METHODS = [["cash", 50], ["upi", 44], ["card", 6]] as const;
