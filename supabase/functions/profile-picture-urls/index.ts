import { createClient } from 'npm:@supabase/supabase-js@2'
import { createProfilePictureHandler } from './handler.js'

Deno.serve(createProfilePictureHandler({ createClient, env: Deno.env }))
