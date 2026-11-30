import { createClient } from 'npm:@supabase/supabase-js@2'
import { createChatAttachmentHandler } from './handler.js'

Deno.serve(createChatAttachmentHandler({ createClient, env: Deno.env }))
