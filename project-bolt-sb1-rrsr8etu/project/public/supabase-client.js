import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.0/+esm';

const supabaseUrl = 'https://txgdechhkfptxrlceddr.supabase.co';   // your Project URL
const supabaseAnonKey = 'sb_publishable_S47qA1gVZOs0HQI2tCnnUA_0G4g43tw';   // your anon public key

export const supabase = createClient(supabaseUrl, supabaseAnonKey);