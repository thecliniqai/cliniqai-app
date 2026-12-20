export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export type Database = {
  public: {
    Tables: {
      ai_calls: {
        Row: {
          accepted: string;
          cost_estimate_paise: number;
          created_at: string;
          error_class: string | null;
          fabrication_drops: number;
          feature: string;
          id: string;
          input_tokens: number;
          latency_ms: number;
          model: string;
          output_tokens: number;
          pii_blocked: boolean;
          prompt_version: string;
          provider: string;
          region: string;
          status: string;
          tenant_id: string;
          user_id: string;
          visit_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          accepted?: string;
          cost_estimate_paise?: number;
          created_at?: string;
          error_class?: string | null;
          fabrication_drops?: number;
          feature: string;
          id?: string;
          input_tokens?: number;
          latency_ms?: number;
          model: string;
          output_tokens?: number;
          pii_blocked?: boolean;
          prompt_version: string;
          provider: string;
          region: string;
          status: string;
          tenant_id: string;
          user_id: string;
          visit_id?: string | null;
        };
        Update: {
          accepted?: string;
          cost_estimate_paise?: number;
          created_at?: string;
          error_class?: string | null;
          fabrication_drops?: number;
          feature?: string;
          id?: string;
          input_tokens?: number;
          latency_ms?: number;
          model?: string;
          output_tokens?: number;
          pii_blocked?: boolean;
          prompt_version?: string;
          provider?: string;
          region?: string;
          status?: string;
          tenant_id?: string;
          user_id?: string;
          visit_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "ai_calls_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "ai_calls_visit_id_fkey";
            columns: ["visit_id"];
            isOneToOne: false;
            referencedRelation: "visits";
            referencedColumns: ["id"];
          },
        ];
      };
      ai_quota_reservations: {
        Row: {
          created_at: string;
          created_by: string | null;
          expires_at: string;
          feature: string;
          id: string;
          period: string;
          tenant_id: string;
          visit_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          created_by?: string | null;
          expires_at: string;
          feature: string;
          id?: string;
          period: string;
          tenant_id: string;
          visit_id?: string | null;
        };
        Update: {
          created_at?: string;
          created_by?: string | null;
          expires_at?: string;
          feature?: string;
          id?: string;
          period?: string;
          tenant_id?: string;
          visit_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "ai_quota_reservations_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "ai_quota_reservations_visit_id_fkey";
            columns: ["visit_id"];
            isOneToOne: false;
            referencedRelation: "visits";
            referencedColumns: ["id"];
          },
        ];
      };
      ai_usage_monthly: {
        Row: {
          feature: string;
          period: string;
          tenant_id: string;
          units: number;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          feature: string;
          period: string;
          tenant_id: string;
          units?: number;
          updated_at?: string;
        };
        Update: {
          feature?: string;
          period?: string;
          tenant_id?: string;
          units?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "ai_usage_monthly_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      api_key_usage_daily: {
        Row: {
          api_key_id: string;
          date: string;
          error_count: number;
          last_request_at: string | null;
          request_count: number;
          tenant_id: string;
        };
        ComputedFields: never;
        Insert: {
          api_key_id: string;
          date: string;
          error_count?: number;
          last_request_at?: string | null;
          request_count?: number;
          tenant_id: string;
        };
        Update: {
          api_key_id?: string;
          date?: string;
          error_count?: number;
          last_request_at?: string | null;
          request_count?: number;
          tenant_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "api_key_usage_daily_tenant_api_key_fkey";
            columns: ["tenant_id", "api_key_id"];
            isOneToOne: false;
            referencedRelation: "api_keys";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "api_key_usage_daily_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      api_keys: {
        Row: {
          created_at: string;
          created_by: string;
          expires_at: string;
          id: string;
          key_hash: string;
          key_prefix: string;
          last_used_at: string | null;
          last4: string | null;
          name: string;
          principal_membership_id: string | null;
          revoked_at: string | null;
          scopes: string[];
          tenant_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          created_by: string;
          expires_at?: string;
          id?: string;
          key_hash: string;
          key_prefix: string;
          last_used_at?: string | null;
          last4?: string | null;
          name: string;
          principal_membership_id?: string | null;
          revoked_at?: string | null;
          scopes?: string[];
          tenant_id: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          created_by?: string;
          expires_at?: string;
          id?: string;
          key_hash?: string;
          key_prefix?: string;
          last_used_at?: string | null;
          last4?: string | null;
          name?: string;
          principal_membership_id?: string | null;
          revoked_at?: string | null;
          scopes?: string[];
          tenant_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "api_keys_principal_membership_id_fkey";
            columns: ["principal_membership_id"];
            isOneToOne: false;
            referencedRelation: "memberships";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "api_keys_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      appointment_reminders: {
        Row: {
          created_at: string;
          due_at: string;
          id: string;
          queue_id: string | null;
          reason: string | null;
          scheduled_at: string;
          status: string;
          tenant_id: string;
          updated_at: string;
          visit_id: string;
          window_h: number;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          due_at: string;
          id?: string;
          queue_id?: string | null;
          reason?: string | null;
          scheduled_at: string;
          status?: string;
          tenant_id: string;
          updated_at?: string;
          visit_id: string;
          window_h: number;
        };
        Update: {
          created_at?: string;
          due_at?: string;
          id?: string;
          queue_id?: string | null;
          reason?: string | null;
          scheduled_at?: string;
          status?: string;
          tenant_id?: string;
          updated_at?: string;
          visit_id?: string;
          window_h?: number;
        };
        Relationships: [
          {
            foreignKeyName: "appointment_reminders_queue_id_fkey";
            columns: ["queue_id"];
            isOneToOne: false;
            referencedRelation: "communication_queue";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "appointment_reminders_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "appointment_reminders_tenant_visit_fkey";
            columns: ["tenant_id", "visit_id"];
            isOneToOne: false;
            referencedRelation: "visits";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      audit_logs: {
        Row: {
          action: string;
          actor_id: string | null;
          actor_role: string;
          actor_type: string;
          api_key_id: string | null;
          entity_id: string | null;
          entity_type: string;
          id: number;
          metadata: Json | null;
          occurred_at: string;
          row_hash: string;
          tenant_id: string;
        };
        ComputedFields: never;
        Insert: {
          action: string;
          actor_id?: string | null;
          actor_role: string;
          actor_type?: string;
          api_key_id?: string | null;
          entity_id?: string | null;
          entity_type: string;
          id?: number;
          metadata?: Json | null;
          occurred_at?: string;
          row_hash?: string;
          tenant_id: string;
        };
        Update: {
          action?: string;
          actor_id?: string | null;
          actor_role?: string;
          actor_type?: string;
          api_key_id?: string | null;
          entity_id?: string | null;
          entity_type?: string;
          id?: number;
          metadata?: Json | null;
          occurred_at?: string;
          row_hash?: string;
          tenant_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "audit_logs_tenant_api_key_fkey";
            columns: ["tenant_id", "api_key_id"];
            isOneToOne: false;
            referencedRelation: "api_keys";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "audit_logs_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      billing_profiles: {
        Row: {
          address: string | null;
          billing_email: string | null;
          created_at: string;
          gstin: string | null;
          legal_name: string;
          plans_branches: boolean;
          state_code: string;
          tenant_id: string;
          updated_at: string;
          version: number;
          whatsapp_billing_opt_in: boolean;
        };
        ComputedFields: never;
        Insert: {
          address?: string | null;
          billing_email?: string | null;
          created_at?: string;
          gstin?: string | null;
          legal_name: string;
          plans_branches?: boolean;
          state_code: string;
          tenant_id: string;
          updated_at?: string;
          version?: number;
          whatsapp_billing_opt_in?: boolean;
        };
        Update: {
          address?: string | null;
          billing_email?: string | null;
          created_at?: string;
          gstin?: string | null;
          legal_name?: string;
          plans_branches?: boolean;
          state_code?: string;
          tenant_id?: string;
          updated_at?: string;
          version?: number;
          whatsapp_billing_opt_in?: boolean;
        };
        Relationships: [
          {
            foreignKeyName: "billing_profiles_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: true;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      cdci_brands: {
        Row: {
          brand_name: string;
          form_id: string | null;
          generic_id: string | null;
          id: string;
          product_id: string | null;
          route_id: string | null;
          supplier_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          brand_name: string;
          form_id?: string | null;
          generic_id?: string | null;
          id: string;
          product_id?: string | null;
          route_id?: string | null;
          supplier_id?: string | null;
        };
        Update: {
          brand_name?: string;
          form_id?: string | null;
          generic_id?: string | null;
          id?: string;
          product_id?: string | null;
          route_id?: string | null;
          supplier_id?: string | null;
        };
        Relationships: [];
      };
      cdci_drug_forms: {
        Row: {
          form_name: string;
          id: string;
        };
        ComputedFields: never;
        Insert: {
          form_name: string;
          id: string;
        };
        Update: {
          form_name?: string;
          id?: string;
        };
        Relationships: [];
      };
      cdci_generics: {
        Row: {
          generic_name: string;
          id: string;
          substance_ids: string[];
        };
        ComputedFields: never;
        Insert: {
          generic_name: string;
          id: string;
          substance_ids?: string[];
        };
        Update: {
          generic_name?: string;
          id?: string;
          substance_ids?: string[];
        };
        Relationships: [];
      };
      cdci_medicines_search: {
        Row: {
          brand_name: string;
          dose_form: string | null;
          generic_name: string | null;
          id: string;
          product_name: string | null;
          route: string | null;
          search_vector: unknown;
          supplier_name: string | null;
        };
        ComputedFields: never;
        Insert: {
          brand_name: string;
          dose_form?: string | null;
          generic_name?: string | null;
          id: string;
          product_name?: string | null;
          route?: string | null;
          search_vector?: never;
          supplier_name?: string | null;
        };
        Update: {
          brand_name?: string;
          dose_form?: string | null;
          generic_name?: string | null;
          id?: string;
          product_name?: string | null;
          route?: string | null;
          search_vector?: never;
          supplier_name?: string | null;
        };
        Relationships: [];
      };
      cdci_products: {
        Row: {
          id: string;
          product_name: string;
        };
        ComputedFields: never;
        Insert: {
          id: string;
          product_name: string;
        };
        Update: {
          id?: string;
          product_name?: string;
        };
        Relationships: [];
      };
      cdci_routes: {
        Row: {
          id: string;
          route_name: string;
        };
        ComputedFields: never;
        Insert: {
          id: string;
          route_name: string;
        };
        Update: {
          id?: string;
          route_name?: string;
        };
        Relationships: [];
      };
      cdci_substances: {
        Row: {
          id: string;
          substance_name: string;
        };
        ComputedFields: never;
        Insert: {
          id: string;
          substance_name: string;
        };
        Update: {
          id?: string;
          substance_name?: string;
        };
        Relationships: [];
      };
      cdci_suppliers: {
        Row: {
          id: string;
          supplier_name: string;
        };
        ComputedFields: never;
        Insert: {
          id: string;
          supplier_name: string;
        };
        Update: {
          id?: string;
          supplier_name?: string;
        };
        Relationships: [];
      };
      clinic_locations: {
        Row: {
          created_at: string;
          id: string;
          is_default: boolean;
          name: string;
          tenant_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          id?: string;
          is_default?: boolean;
          name: string;
          tenant_id: string;
        };
        Update: {
          created_at?: string;
          id?: string;
          is_default?: boolean;
          name?: string;
          tenant_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "clinic_locations_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      clinic_versions: {
        Row: {
          changed_at: string;
          domain: string;
          last_xact: unknown;
          tenant_id: string;
          version: number;
        };
        ComputedFields: never;
        Insert: {
          changed_at?: string;
          domain: string;
          last_xact?: unknown;
          tenant_id: string;
          version?: number;
        };
        Update: {
          changed_at?: string;
          domain?: string;
          last_xact?: unknown;
          tenant_id?: string;
          version?: number;
        };
        Relationships: [
          {
            foreignKeyName: "clinic_versions_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      clinical_notes: {
        Row: {
          advice: string[];
          ai_provenance: Json | null;
          chief_complaints: NonNullable<Json>;
          clinical_notes: string | null;
          created_at: string;
          draft_version: number;
          investigations_advised: string[];
          specialty_data: NonNullable<Json>;
          tenant_id: string;
          updated_at: string;
          visit_id: string;
          vitals: NonNullable<Json>;
        };
        ComputedFields: never;
        Insert: {
          advice?: string[];
          ai_provenance?: Json | null;
          chief_complaints?: NonNullable<Json>;
          clinical_notes?: string | null;
          created_at?: string;
          draft_version?: number;
          investigations_advised?: string[];
          specialty_data?: NonNullable<Json>;
          tenant_id: string;
          updated_at?: string;
          visit_id: string;
          vitals?: NonNullable<Json>;
        };
        Update: {
          advice?: string[];
          ai_provenance?: Json | null;
          chief_complaints?: NonNullable<Json>;
          clinical_notes?: string | null;
          created_at?: string;
          draft_version?: number;
          investigations_advised?: string[];
          specialty_data?: NonNullable<Json>;
          tenant_id?: string;
          updated_at?: string;
          visit_id?: string;
          vitals?: NonNullable<Json>;
        };
        Relationships: [
          {
            foreignKeyName: "clinical_notes_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "clinical_notes_tenant_visit_fkey";
            columns: ["tenant_id", "visit_id"];
            isOneToOne: false;
            referencedRelation: "visits";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      communication_queue: {
        Row: {
          appointment_id: string | null;
          channel: string;
          created_at: string;
          created_by: string | null;
          dedupe_key: string | null;
          error_message: string | null;
          external_message_id: string | null;
          id: string;
          max_retries: number;
          message_type: string;
          metadata: Json | null;
          next_retry_at: string;
          patient_id: string | null;
          recipient_phone: string | null;
          recipient_user_id: string | null;
          retry_count: number;
          sent_at: string | null;
          status: string;
          template_id: string;
          template_params: NonNullable<Json>;
          tenant_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          appointment_id?: string | null;
          channel: string;
          created_at?: string;
          created_by?: string | null;
          dedupe_key?: string | null;
          error_message?: string | null;
          external_message_id?: string | null;
          id?: string;
          max_retries?: number;
          message_type: string;
          metadata?: Json | null;
          next_retry_at?: string;
          patient_id?: string | null;
          recipient_phone?: string | null;
          recipient_user_id?: string | null;
          retry_count?: number;
          sent_at?: string | null;
          status?: string;
          template_id: string;
          template_params?: NonNullable<Json>;
          tenant_id: string;
          updated_at?: string;
        };
        Update: {
          appointment_id?: string | null;
          channel?: string;
          created_at?: string;
          created_by?: string | null;
          dedupe_key?: string | null;
          error_message?: string | null;
          external_message_id?: string | null;
          id?: string;
          max_retries?: number;
          message_type?: string;
          metadata?: Json | null;
          next_retry_at?: string;
          patient_id?: string | null;
          recipient_phone?: string | null;
          recipient_user_id?: string | null;
          retry_count?: number;
          sent_at?: string | null;
          status?: string;
          template_id?: string;
          template_params?: NonNullable<Json>;
          tenant_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "communication_queue_tenant_appointment_fkey";
            columns: ["tenant_id", "appointment_id"];
            isOneToOne: false;
            referencedRelation: "visits";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "communication_queue_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "communication_queue_tenant_patient_fkey";
            columns: ["tenant_id", "patient_id"];
            isOneToOne: false;
            referencedRelation: "patients";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      consent_records: {
        Row: {
          channel: string | null;
          consent_type: string;
          evidence: string;
          guardian_name: string | null;
          guardian_relation: string | null;
          id: string;
          language: string | null;
          note: string | null;
          notice_version: string | null;
          patient_id: string;
          recorded_at: string;
          recorded_by: string | null;
          status: string;
          tenant_id: string;
        };
        ComputedFields: never;
        Insert: {
          channel?: string | null;
          consent_type: string;
          evidence?: string;
          guardian_name?: string | null;
          guardian_relation?: string | null;
          id?: string;
          language?: string | null;
          note?: string | null;
          notice_version?: string | null;
          patient_id: string;
          recorded_at?: string;
          recorded_by?: string | null;
          status: string;
          tenant_id: string;
        };
        Update: {
          channel?: string | null;
          consent_type?: string;
          evidence?: string;
          guardian_name?: string | null;
          guardian_relation?: string | null;
          id?: string;
          language?: string | null;
          note?: string | null;
          notice_version?: string | null;
          patient_id?: string;
          recorded_at?: string;
          recorded_by?: string | null;
          status?: string;
          tenant_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "consent_records_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "consent_records_tenant_patient_fkey";
            columns: ["tenant_id", "patient_id"];
            isOneToOne: false;
            referencedRelation: "patients";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      consultation_diagnoses: {
        Row: {
          created_at: string;
          diagnosis_name: string;
          icd11_code: string | null;
          id: string;
          is_chronic: boolean;
          is_custom: boolean;
          notes: string | null;
          patient_id: string;
          snomed_concept_id: string | null;
          tenant_id: string;
          visit_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          diagnosis_name: string;
          icd11_code?: string | null;
          id?: string;
          is_chronic?: boolean;
          is_custom?: boolean;
          notes?: string | null;
          patient_id: string;
          snomed_concept_id?: string | null;
          tenant_id: string;
          visit_id: string;
        };
        Update: {
          created_at?: string;
          diagnosis_name?: string;
          icd11_code?: string | null;
          id?: string;
          is_chronic?: boolean;
          is_custom?: boolean;
          notes?: string | null;
          patient_id?: string;
          snomed_concept_id?: string | null;
          tenant_id?: string;
          visit_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "consultation_diagnoses_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "consultation_diagnoses_tenant_patient_fkey";
            columns: ["tenant_id", "patient_id"];
            isOneToOne: false;
            referencedRelation: "patients";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "consultation_diagnoses_tenant_visit_fkey";
            columns: ["tenant_id", "visit_id"];
            isOneToOne: false;
            referencedRelation: "visits";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      consultations: {
        Row: {
          chief_complaint: string | null;
          clinical_notes: string | null;
          created_at: string;
          doctor_id: string;
          icd10_code: string | null;
          icd10_display: string | null;
          id: string;
          patient_id: string;
          tenant_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          chief_complaint?: string | null;
          clinical_notes?: string | null;
          created_at?: string;
          doctor_id: string;
          icd10_code?: string | null;
          icd10_display?: string | null;
          id?: string;
          patient_id: string;
          tenant_id: string;
          updated_at?: string;
        };
        Update: {
          chief_complaint?: string | null;
          clinical_notes?: string | null;
          created_at?: string;
          doctor_id?: string;
          icd10_code?: string | null;
          icd10_display?: string | null;
          id?: string;
          patient_id?: string;
          tenant_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "consultations_tenant_doctor_fkey";
            columns: ["doctor_id", "tenant_id"];
            isOneToOne: false;
            referencedRelation: "memberships";
            referencedColumns: ["user_id", "tenant_id"];
          },
          {
            foreignKeyName: "consultations_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "consultations_tenant_patient_fkey";
            columns: ["tenant_id", "patient_id"];
            isOneToOne: false;
            referencedRelation: "patients";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      deletion_certificates: {
        Row: {
          backup_retention_note: string;
          batch_id: string | null;
          clinic_name: string;
          counts: NonNullable<Json>;
          id: string;
          notified_at: string | null;
          notify_email: string | null;
          purged_at: string;
          storage_bytes: number;
          storage_objects: number;
          tenant_id: string;
        };
        ComputedFields: never;
        Insert: {
          backup_retention_note: string;
          batch_id?: string | null;
          clinic_name: string;
          counts: NonNullable<Json>;
          id?: string;
          notified_at?: string | null;
          notify_email?: string | null;
          purged_at?: string;
          storage_bytes?: number;
          storage_objects?: number;
          tenant_id: string;
        };
        Update: {
          backup_retention_note?: string;
          batch_id?: string | null;
          clinic_name?: string;
          counts?: NonNullable<Json>;
          id?: string;
          notified_at?: string | null;
          notify_email?: string | null;
          purged_at?: string;
          storage_bytes?: number;
          storage_objects?: number;
          tenant_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "deletion_certificates_batch_id_fkey";
            columns: ["batch_id"];
            isOneToOne: false;
            referencedRelation: "purge_batches";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "deletion_certificates_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: true;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      doctor_custom_diagnoses: {
        Row: {
          created_at: string;
          diagnosis_name: string;
          doctor_id: string;
          id: string;
          specialty: string | null;
          tenant_id: string;
          updated_at: string;
          use_count: number;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          diagnosis_name: string;
          doctor_id: string;
          id?: string;
          specialty?: string | null;
          tenant_id: string;
          updated_at?: string;
          use_count?: number;
        };
        Update: {
          created_at?: string;
          diagnosis_name?: string;
          doctor_id?: string;
          id?: string;
          specialty?: string | null;
          tenant_id?: string;
          updated_at?: string;
          use_count?: number;
        };
        Relationships: [
          {
            foreignKeyName: "doctor_custom_diagnoses_tenant_doctor_fkey";
            columns: ["doctor_id", "tenant_id"];
            isOneToOne: false;
            referencedRelation: "memberships";
            referencedColumns: ["user_id", "tenant_id"];
          },
          {
            foreignKeyName: "doctor_custom_diagnoses_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      doctor_custom_medicines: {
        Row: {
          created_at: string;
          default_dosage: string | null;
          default_duration: string | null;
          default_timing: string | null;
          doctor_id: string;
          dose_form: string | null;
          generic_name: string | null;
          id: string;
          medicine_name: string;
          tenant_id: string;
          updated_at: string;
          use_count: number;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          default_dosage?: string | null;
          default_duration?: string | null;
          default_timing?: string | null;
          doctor_id: string;
          dose_form?: string | null;
          generic_name?: string | null;
          id?: string;
          medicine_name: string;
          tenant_id: string;
          updated_at?: string;
          use_count?: number;
        };
        Update: {
          created_at?: string;
          default_dosage?: string | null;
          default_duration?: string | null;
          default_timing?: string | null;
          doctor_id?: string;
          dose_form?: string | null;
          generic_name?: string | null;
          id?: string;
          medicine_name?: string;
          tenant_id?: string;
          updated_at?: string;
          use_count?: number;
        };
        Relationships: [
          {
            foreignKeyName: "doctor_custom_medicines_tenant_doctor_fkey";
            columns: ["doctor_id", "tenant_id"];
            isOneToOne: false;
            referencedRelation: "memberships";
            referencedColumns: ["user_id", "tenant_id"];
          },
          {
            foreignKeyName: "doctor_custom_medicines_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      doctor_prescription_templates: {
        Row: {
          created_at: string;
          doctor_id: string;
          id: string;
          items: NonNullable<Json>;
          specialty: string | null;
          template_name: string;
          tenant_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          doctor_id: string;
          id?: string;
          items?: NonNullable<Json>;
          specialty?: string | null;
          template_name: string;
          tenant_id: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          doctor_id?: string;
          id?: string;
          items?: NonNullable<Json>;
          specialty?: string | null;
          template_name?: string;
          tenant_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "doctor_prescription_templates_tenant_doctor_fkey";
            columns: ["doctor_id", "tenant_id"];
            isOneToOne: false;
            referencedRelation: "memberships";
            referencedColumns: ["user_id", "tenant_id"];
          },
          {
            foreignKeyName: "doctor_prescription_templates_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      doctor_signature_captures: {
        Row: {
          created_at: string;
          expires_at: string;
          id: string;
          revoked_at: string | null;
          tenant_id: string;
          token_hash: string;
          upload_attempts: number;
          used_at: string | null;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          expires_at: string;
          id?: string;
          revoked_at?: string | null;
          tenant_id: string;
          token_hash: string;
          upload_attempts?: number;
          used_at?: string | null;
          user_id: string;
        };
        Update: {
          created_at?: string;
          expires_at?: string;
          id?: string;
          revoked_at?: string | null;
          tenant_id?: string;
          token_hash?: string;
          upload_attempts?: number;
          used_at?: string | null;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "doctor_signature_captures_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      doctor_signature_pending: {
        Row: {
          capture_id: string | null;
          created_at: string;
          height: number;
          png: string;
          sha256: string;
          source: string;
          tenant_id: string;
          user_id: string;
          version: number;
          width: number;
        };
        ComputedFields: never;
        Insert: {
          capture_id?: string | null;
          created_at?: string;
          height: number;
          png: string;
          sha256: string;
          source: string;
          tenant_id: string;
          user_id: string;
          version: number;
          width: number;
        };
        Update: {
          capture_id?: string | null;
          created_at?: string;
          height?: number;
          png?: string;
          sha256?: string;
          source?: string;
          tenant_id?: string;
          user_id?: string;
          version?: number;
          width?: number;
        };
        Relationships: [
          {
            foreignKeyName: "doctor_signature_pending_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      doctor_signature_settings: {
        Row: {
          print_signature: boolean;
          tenant_id: string;
          updated_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          print_signature?: boolean;
          tenant_id: string;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          print_signature?: boolean;
          tenant_id?: string;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "doctor_signature_settings_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      doctor_signatures: {
        Row: {
          byte_size: number;
          created_at: string;
          height: number;
          id: string;
          retired_at: string | null;
          sha256: string;
          source: string;
          storage_path: string;
          tenant_id: string;
          user_id: string;
          version: number;
          width: number;
        };
        ComputedFields: never;
        Insert: {
          byte_size: number;
          created_at?: string;
          height: number;
          id?: string;
          retired_at?: string | null;
          sha256: string;
          source: string;
          storage_path: string;
          tenant_id: string;
          user_id: string;
          version: number;
          width: number;
        };
        Update: {
          byte_size?: number;
          created_at?: string;
          height?: number;
          id?: string;
          retired_at?: string | null;
          sha256?: string;
          source?: string;
          storage_path?: string;
          tenant_id?: string;
          user_id?: string;
          version?: number;
          width?: number;
        };
        Relationships: [
          {
            foreignKeyName: "doctor_signatures_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      doctor_text_macros: {
        Row: {
          created_at: string;
          doctor_id: string;
          expansion: string;
          id: string;
          shortcut: string;
          tenant_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          doctor_id: string;
          expansion: string;
          id?: string;
          shortcut: string;
          tenant_id: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          doctor_id?: string;
          expansion?: string;
          id?: string;
          shortcut?: string;
          tenant_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "doctor_text_macros_tenant_doctor_fkey";
            columns: ["doctor_id", "tenant_id"];
            isOneToOne: false;
            referencedRelation: "memberships";
            referencedColumns: ["user_id", "tenant_id"];
          },
          {
            foreignKeyName: "doctor_text_macros_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      document_share_tokens: {
        Row: {
          access_count: number;
          created_at: string;
          created_by: string | null;
          document_id: string | null;
          expires_at: string;
          id: string;
          last_accessed_at: string | null;
          resource_id: string | null;
          resource_type: string;
          revoked_at: string | null;
          tenant_id: string;
          token_hash: string;
        };
        ComputedFields: never;
        Insert: {
          access_count?: number;
          created_at?: string;
          created_by?: string | null;
          document_id?: string | null;
          expires_at?: string;
          id?: string;
          last_accessed_at?: string | null;
          resource_id?: string | null;
          resource_type?: string;
          revoked_at?: string | null;
          tenant_id: string;
          token_hash: string;
        };
        Update: {
          access_count?: number;
          created_at?: string;
          created_by?: string | null;
          document_id?: string | null;
          expires_at?: string;
          id?: string;
          last_accessed_at?: string | null;
          resource_id?: string | null;
          resource_type?: string;
          revoked_at?: string | null;
          tenant_id?: string;
          token_hash?: string;
        };
        Relationships: [
          {
            foreignKeyName: "document_share_tokens_tenant_document_fkey";
            columns: ["tenant_id", "document_id"];
            isOneToOne: false;
            referencedRelation: "patient_documents";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "document_share_tokens_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      entitlement_keys: {
        Row: {
          created_at: string;
          description: string;
          key: string;
          kind: string;
          owner_doc: string;
          quota_key: string | null;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          description: string;
          key: string;
          kind: string;
          owner_doc: string;
          quota_key?: string | null;
        };
        Update: {
          created_at?: string;
          description?: string;
          key?: string;
          kind?: string;
          owner_doc?: string;
          quota_key?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "entitlement_keys_quota_key_fkey";
            columns: ["quota_key"];
            isOneToOne: false;
            referencedRelation: "entitlement_keys";
            referencedColumns: ["key"];
          },
        ];
      };
      follow_ups: {
        Row: {
          created_at: string;
          doctor_id: string;
          follow_up_date: string;
          id: string;
          notes: string | null;
          patient_id: string;
          status: string;
          tenant_id: string;
          visit_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          doctor_id: string;
          follow_up_date: string;
          id?: string;
          notes?: string | null;
          patient_id: string;
          status?: string;
          tenant_id: string;
          visit_id?: string | null;
        };
        Update: {
          created_at?: string;
          doctor_id?: string;
          follow_up_date?: string;
          id?: string;
          notes?: string | null;
          patient_id?: string;
          status?: string;
          tenant_id?: string;
          visit_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "follow_ups_tenant_doctor_fkey";
            columns: ["doctor_id", "tenant_id"];
            isOneToOne: false;
            referencedRelation: "memberships";
            referencedColumns: ["user_id", "tenant_id"];
          },
          {
            foreignKeyName: "follow_ups_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "follow_ups_tenant_patient_fkey";
            columns: ["tenant_id", "patient_id"];
            isOneToOne: false;
            referencedRelation: "patients";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "follow_ups_tenant_visit_fkey";
            columns: ["tenant_id", "visit_id"];
            isOneToOne: false;
            referencedRelation: "visits";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      in_app_notifications: {
        Row: {
          category: string;
          created_at: string;
          event_type: string;
          id: string;
          is_read: boolean;
          link_url: string | null;
          message: string;
          metadata: Json | null;
          read_at: string | null;
          recipient_role: string | null;
          recipient_user_id: string | null;
          tenant_id: string;
          title: string;
        };
        ComputedFields: never;
        Insert: {
          category: string;
          created_at?: string;
          event_type: string;
          id?: string;
          is_read?: boolean;
          link_url?: string | null;
          message: string;
          metadata?: Json | null;
          read_at?: string | null;
          recipient_role?: string | null;
          recipient_user_id?: string | null;
          tenant_id: string;
          title: string;
        };
        Update: {
          category?: string;
          created_at?: string;
          event_type?: string;
          id?: string;
          is_read?: boolean;
          link_url?: string | null;
          message?: string;
          metadata?: Json | null;
          read_at?: string | null;
          recipient_role?: string | null;
          recipient_user_id?: string | null;
          tenant_id?: string;
          title?: string;
        };
        Relationships: [
          {
            foreignKeyName: "in_app_notifications_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      invitations: {
        Row: {
          consumed_at: string | null;
          consumed_by: string | null;
          created_at: string;
          created_by: string;
          expires_at: string;
          id: string;
          invited_address: string;
          last_sent_at: string | null;
          revoked_at: string | null;
          revoked_by: string | null;
          role: string;
          roles: string[];
          send_count: number;
          tenant_id: string;
          token_hash: string | null;
          token_version: number;
        };
        ComputedFields: never;
        Insert: {
          consumed_at?: string | null;
          consumed_by?: string | null;
          created_at?: string;
          created_by: string;
          expires_at: string;
          id?: string;
          invited_address: string;
          last_sent_at?: string | null;
          revoked_at?: string | null;
          revoked_by?: string | null;
          role: string;
          roles?: string[];
          send_count?: number;
          tenant_id: string;
          token_hash?: string | null;
          token_version?: number;
        };
        Update: {
          consumed_at?: string | null;
          consumed_by?: string | null;
          created_at?: string;
          created_by?: string;
          expires_at?: string;
          id?: string;
          invited_address?: string;
          last_sent_at?: string | null;
          revoked_at?: string | null;
          revoked_by?: string | null;
          role?: string;
          roles?: string[];
          send_count?: number;
          tenant_id?: string;
          token_hash?: string | null;
          token_version?: number;
        };
        Relationships: [
          {
            foreignKeyName: "invitations_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      invoice_items: {
        Row: {
          created_at: string;
          description: string;
          id: string;
          invoice_id: string;
          item_type: string;
          quantity: number;
          tenant_id: string;
          total_price: number;
          unit_price: number;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          description: string;
          id?: string;
          invoice_id: string;
          item_type: string;
          quantity?: number;
          tenant_id: string;
          total_price?: number;
          unit_price?: number;
        };
        Update: {
          created_at?: string;
          description?: string;
          id?: string;
          invoice_id?: string;
          item_type?: string;
          quantity?: number;
          tenant_id?: string;
          total_price?: number;
          unit_price?: number;
        };
        Relationships: [
          {
            foreignKeyName: "invoice_items_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "invoice_items_tenant_invoice_fkey";
            columns: ["tenant_id", "invoice_id"];
            isOneToOne: false;
            referencedRelation: "invoices";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      invoice_refunds: {
        Row: {
          amount: number;
          command_id: string;
          id: string;
          invoice_id: string;
          kind: string;
          payment_id: string | null;
          payment_method: string;
          reason: string;
          recorded_at: string;
          recorded_by: string;
          tenant_id: string;
        };
        ComputedFields: never;
        Insert: {
          amount: number;
          command_id: string;
          id?: string;
          invoice_id: string;
          kind: string;
          payment_id?: string | null;
          payment_method: string;
          reason: string;
          recorded_at?: string;
          recorded_by: string;
          tenant_id: string;
        };
        Update: {
          amount?: number;
          command_id?: string;
          id?: string;
          invoice_id?: string;
          kind?: string;
          payment_id?: string | null;
          payment_method?: string;
          reason?: string;
          recorded_at?: string;
          recorded_by?: string;
          tenant_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "invoice_refunds_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "invoice_refunds_tenant_invoice_fkey";
            columns: ["tenant_id", "invoice_id"];
            isOneToOne: false;
            referencedRelation: "invoices";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "invoice_refunds_tenant_payment_fkey";
            columns: ["tenant_id", "payment_id"];
            isOneToOne: false;
            referencedRelation: "payments";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      invoices: {
        Row: {
          created_at: string;
          discount: number;
          id: string;
          invoice_number: string;
          location_id: string;
          patient_id: string;
          row_version: number;
          status: string;
          subtotal: number;
          tax: number;
          tenant_id: string;
          total_amount: number;
          updated_at: string;
          visit_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          discount?: number;
          id?: string;
          invoice_number: string;
          location_id?: string;
          patient_id: string;
          row_version?: number;
          status?: string;
          subtotal?: number;
          tax?: number;
          tenant_id: string;
          total_amount?: number;
          updated_at?: string;
          visit_id: string;
        };
        Update: {
          created_at?: string;
          discount?: number;
          id?: string;
          invoice_number?: string;
          location_id?: string;
          patient_id?: string;
          row_version?: number;
          status?: string;
          subtotal?: number;
          tax?: number;
          tenant_id?: string;
          total_amount?: number;
          updated_at?: string;
          visit_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "invoices_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "invoices_tenant_location_fkey";
            columns: ["tenant_id", "location_id"];
            isOneToOne: false;
            referencedRelation: "clinic_locations";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "invoices_tenant_patient_fkey";
            columns: ["tenant_id", "patient_id"];
            isOneToOne: false;
            referencedRelation: "patients";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "invoices_tenant_visit_fkey";
            columns: ["tenant_id", "visit_id"];
            isOneToOne: false;
            referencedRelation: "visits";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      memberships: {
        Row: {
          availability_schedule: Json | null;
          created_at: string;
          default_slot_duration_minutes: number | null;
          default_specialty: string | null;
          full_name: string | null;
          id: string;
          medical_council_reg_no: string | null;
          phone: string | null;
          qualifications: string | null;
          removed_at: string | null;
          removed_by: string | null;
          role: string;
          roles: string[];
          signature_url: string | null;
          status: string;
          tenant_id: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          availability_schedule?: Json | null;
          created_at?: string;
          default_slot_duration_minutes?: number | null;
          default_specialty?: string | null;
          full_name?: string | null;
          id?: string;
          medical_council_reg_no?: string | null;
          phone?: string | null;
          qualifications?: string | null;
          removed_at?: string | null;
          removed_by?: string | null;
          role: string;
          roles?: string[];
          signature_url?: string | null;
          status?: string;
          tenant_id: string;
          user_id: string;
        };
        Update: {
          availability_schedule?: Json | null;
          created_at?: string;
          default_slot_duration_minutes?: number | null;
          default_specialty?: string | null;
          full_name?: string | null;
          id?: string;
          medical_council_reg_no?: string | null;
          phone?: string | null;
          qualifications?: string | null;
          removed_at?: string | null;
          removed_by?: string | null;
          role?: string;
          roles?: string[];
          signature_url?: string | null;
          status?: string;
          tenant_id?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "memberships_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      opd_diagnoses: {
        Row: {
          category: string | null;
          icd11_code: string | null;
          id: string;
          is_chronic: boolean;
          name: string;
          snomed_concept_id: string | null;
          specialties: string[] | null;
          synonyms: string[] | null;
        };
        ComputedFields: never;
        Insert: {
          category?: string | null;
          icd11_code?: string | null;
          id?: string;
          is_chronic?: boolean;
          name: string;
          snomed_concept_id?: string | null;
          specialties?: string[] | null;
          synonyms?: string[] | null;
        };
        Update: {
          category?: string | null;
          icd11_code?: string | null;
          id?: string;
          is_chronic?: boolean;
          name?: string;
          snomed_concept_id?: string | null;
          specialties?: string[] | null;
          synonyms?: string[] | null;
        };
        Relationships: [];
      };
      patient_documents: {
        Row: {
          client_request_id: string | null;
          created_at: string;
          document_type: string;
          file_size_bytes: number;
          id: string;
          is_abnormal: boolean;
          mime_type: string;
          notes: string | null;
          original_filename: string;
          patient_id: string;
          report_date: string;
          storage_path: string;
          tenant_id: string;
          title: string;
          updated_at: string;
          uploaded_by: string;
          visit_id: string | null;
          void_reason: string | null;
          voided_at: string | null;
          voided_by: string | null;
        };
        ComputedFields: never;
        Insert: {
          client_request_id?: string | null;
          created_at?: string;
          document_type?: string;
          file_size_bytes: number;
          id?: string;
          is_abnormal?: boolean;
          mime_type: string;
          notes?: string | null;
          original_filename: string;
          patient_id: string;
          report_date: string;
          storage_path: string;
          tenant_id: string;
          title: string;
          updated_at?: string;
          uploaded_by: string;
          visit_id?: string | null;
          void_reason?: string | null;
          voided_at?: string | null;
          voided_by?: string | null;
        };
        Update: {
          client_request_id?: string | null;
          created_at?: string;
          document_type?: string;
          file_size_bytes?: number;
          id?: string;
          is_abnormal?: boolean;
          mime_type?: string;
          notes?: string | null;
          original_filename?: string;
          patient_id?: string;
          report_date?: string;
          storage_path?: string;
          tenant_id?: string;
          title?: string;
          updated_at?: string;
          uploaded_by?: string;
          visit_id?: string | null;
          void_reason?: string | null;
          voided_at?: string | null;
          voided_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "patient_documents_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "patient_documents_tenant_patient_fkey";
            columns: ["tenant_id", "patient_id"];
            isOneToOne: false;
            referencedRelation: "patients";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "patient_documents_tenant_visit_fkey";
            columns: ["tenant_id", "visit_id"];
            isOneToOne: false;
            referencedRelation: "visits";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      patients: {
        Row: {
          abha_id: string | null;
          address: Json | null;
          age: number | null;
          ai_processing_objected: boolean;
          allergies: string[] | null;
          anonymised_at: string | null;
          chronic_conditions: string[] | null;
          created_at: string;
          created_by: string;
          date_of_birth: string | null;
          emergency_contact: Json | null;
          erased_at: string | null;
          erasure_reason: string | null;
          files_purged_at: string | null;
          full_name: string;
          guardian_name: string | null;
          guardian_phone: string | null;
          guardian_relationship: string | null;
          hfr_facility_id: string | null;
          id: string;
          is_deleted: boolean;
          national_health_id: string | null;
          objected_at: string | null;
          objection_recorded_by: string | null;
          phone: string;
          preferred_language: string;
          sex: string | null;
          status: string | null;
          tenant_id: string;
          updated_at: string;
          whatsapp_opt_out: boolean;
        };
        ComputedFields: never;
        Insert: {
          abha_id?: string | null;
          address?: Json | null;
          age?: number | null;
          ai_processing_objected?: boolean;
          allergies?: string[] | null;
          anonymised_at?: string | null;
          chronic_conditions?: string[] | null;
          created_at?: string;
          created_by: string;
          date_of_birth?: string | null;
          emergency_contact?: Json | null;
          erased_at?: string | null;
          erasure_reason?: string | null;
          files_purged_at?: string | null;
          full_name: string;
          guardian_name?: string | null;
          guardian_phone?: string | null;
          guardian_relationship?: string | null;
          hfr_facility_id?: string | null;
          id?: string;
          is_deleted?: boolean;
          national_health_id?: string | null;
          objected_at?: string | null;
          objection_recorded_by?: string | null;
          phone: string;
          preferred_language?: string;
          sex?: string | null;
          status?: string | null;
          tenant_id: string;
          updated_at?: string;
          whatsapp_opt_out?: boolean;
        };
        Update: {
          abha_id?: string | null;
          address?: Json | null;
          age?: number | null;
          ai_processing_objected?: boolean;
          allergies?: string[] | null;
          anonymised_at?: string | null;
          chronic_conditions?: string[] | null;
          created_at?: string;
          created_by?: string;
          date_of_birth?: string | null;
          emergency_contact?: Json | null;
          erased_at?: string | null;
          erasure_reason?: string | null;
          files_purged_at?: string | null;
          full_name?: string;
          guardian_name?: string | null;
          guardian_phone?: string | null;
          guardian_relationship?: string | null;
          hfr_facility_id?: string | null;
          id?: string;
          is_deleted?: boolean;
          national_health_id?: string | null;
          objected_at?: string | null;
          objection_recorded_by?: string | null;
          phone?: string;
          preferred_language?: string;
          sex?: string | null;
          status?: string | null;
          tenant_id?: string;
          updated_at?: string;
          whatsapp_opt_out?: boolean;
        };
        Relationships: [
          {
            foreignKeyName: "patients_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      payments: {
        Row: {
          amount: number;
          command_id: string | null;
          id: string;
          invoice_id: string;
          notes: string | null;
          payment_method: string;
          recorded_at: string;
          recorded_by: string | null;
          recorded_by_system: string | null;
          reference_number: string | null;
          tenant_id: string;
        };
        ComputedFields: never;
        Insert: {
          amount: number;
          command_id?: string | null;
          id?: string;
          invoice_id: string;
          notes?: string | null;
          payment_method: string;
          recorded_at?: string;
          recorded_by?: string | null;
          recorded_by_system?: string | null;
          reference_number?: string | null;
          tenant_id: string;
        };
        Update: {
          amount?: number;
          command_id?: string | null;
          id?: string;
          invoice_id?: string;
          notes?: string | null;
          payment_method?: string;
          recorded_at?: string;
          recorded_by?: string | null;
          recorded_by_system?: string | null;
          reference_number?: string | null;
          tenant_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "payments_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "payments_tenant_invoice_fkey";
            columns: ["tenant_id", "invoice_id"];
            isOneToOne: false;
            referencedRelation: "invoices";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      plan_entitlements: {
        Row: {
          enabled: boolean;
          key: string;
          limit_value: number | null;
          plan_id: string;
        };
        ComputedFields: never;
        Insert: {
          enabled?: boolean;
          key: string;
          limit_value?: number | null;
          plan_id: string;
        };
        Update: {
          enabled?: boolean;
          key?: string;
          limit_value?: number | null;
          plan_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "plan_entitlements_key_fkey";
            columns: ["key"];
            isOneToOne: false;
            referencedRelation: "entitlement_keys";
            referencedColumns: ["key"];
          },
          {
            foreignKeyName: "plan_entitlements_plan_id_fkey";
            columns: ["plan_id"];
            isOneToOne: false;
            referencedRelation: "plans";
            referencedColumns: ["id"];
          },
        ];
      };
      plan_prices: {
        Row: {
          active_from: string;
          active_until: string | null;
          base_amount_paise: number;
          billing_model: string;
          charge_amount_paise: number | null;
          created_at: string;
          currency: string;
          id: string;
          included_units: number | null;
          interval: string | null;
          interval_count: number | null;
          overage_unit_amount_paise: number | null;
          plan_id: string;
          provider: string;
          provider_plan_id: string | null;
          tax_inclusive: boolean;
          tax_rate_bp: number;
          tiers: Json | null;
          unit: string | null;
          unit_amount_paise: number | null;
        };
        ComputedFields: never;
        Insert: {
          active_from?: string;
          active_until?: string | null;
          base_amount_paise: number;
          billing_model: string;
          charge_amount_paise?: never;
          created_at?: string;
          currency?: string;
          id?: string;
          included_units?: number | null;
          interval?: string | null;
          interval_count?: number | null;
          overage_unit_amount_paise?: number | null;
          plan_id: string;
          provider?: string;
          provider_plan_id?: string | null;
          tax_inclusive?: boolean;
          tax_rate_bp: number;
          tiers?: Json | null;
          unit?: string | null;
          unit_amount_paise?: number | null;
        };
        Update: {
          active_from?: string;
          active_until?: string | null;
          base_amount_paise?: number;
          billing_model?: string;
          charge_amount_paise?: never;
          created_at?: string;
          currency?: string;
          id?: string;
          included_units?: number | null;
          interval?: string | null;
          interval_count?: number | null;
          overage_unit_amount_paise?: number | null;
          plan_id?: string;
          provider?: string;
          provider_plan_id?: string | null;
          tax_inclusive?: boolean;
          tax_rate_bp?: number;
          tiers?: Json | null;
          unit?: string | null;
          unit_amount_paise?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "plan_prices_plan_id_fkey";
            columns: ["plan_id"];
            isOneToOne: false;
            referencedRelation: "plans";
            referencedColumns: ["id"];
          },
        ];
      };
      plans: {
        Row: {
          category: string;
          code: string;
          created_at: string;
          description: string | null;
          first_charge_grace_days: number;
          id: string;
          kind: string;
          name: string;
          purchasable: boolean;
          renewal_grace_days: number;
          status: string;
          trial_days: number | null;
          trial_plan_id: string | null;
          updated_at: string;
          visibility: string;
        };
        ComputedFields: never;
        Insert: {
          category: string;
          code: string;
          created_at?: string;
          description?: string | null;
          first_charge_grace_days?: number;
          id?: string;
          kind: string;
          name: string;
          purchasable?: boolean;
          renewal_grace_days?: number;
          status?: string;
          trial_days?: number | null;
          trial_plan_id?: string | null;
          updated_at?: string;
          visibility?: string;
        };
        Update: {
          category?: string;
          code?: string;
          created_at?: string;
          description?: string | null;
          first_charge_grace_days?: number;
          id?: string;
          kind?: string;
          name?: string;
          purchasable?: boolean;
          renewal_grace_days?: number;
          status?: string;
          trial_days?: number | null;
          trial_plan_id?: string | null;
          updated_at?: string;
          visibility?: string;
        };
        Relationships: [
          {
            foreignKeyName: "plans_trial_plan_id_fkey";
            columns: ["trial_plan_id"];
            isOneToOne: false;
            referencedRelation: "plans";
            referencedColumns: ["id"];
          },
        ];
      };
      platform_admins: {
        Row: {
          granted_at: string;
          granted_by: string | null;
          revoked_at: string | null;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          granted_at?: string;
          granted_by?: string | null;
          revoked_at?: string | null;
          user_id: string;
        };
        Update: {
          granted_at?: string;
          granted_by?: string | null;
          revoked_at?: string | null;
          user_id?: string;
        };
        Relationships: [];
      };
      platform_audit_log: {
        Row: {
          action: string;
          actor_id: string | null;
          channel: string;
          id: string;
          occurred_at: string;
          payload: NonNullable<Json>;
          row_hash: string;
          target_tenant_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          action: string;
          actor_id?: string | null;
          channel: string;
          id?: string;
          occurred_at?: string;
          payload?: NonNullable<Json>;
          row_hash?: string;
          target_tenant_id?: string | null;
        };
        Update: {
          action?: string;
          actor_id?: string | null;
          channel?: string;
          id?: string;
          occurred_at?: string;
          payload?: NonNullable<Json>;
          row_hash?: string;
          target_tenant_id?: string | null;
        };
        Relationships: [];
      };
      platform_settings: {
        Row: {
          ai_features: NonNullable<Json>;
          api_v1_enabled: boolean;
          credit_notes_reported_through_fy: string | null;
          enabled_specialties: string[];
          gst_retention_months: number;
          id: boolean;
          lock_window_days: number;
          log_retention_days: number;
          offer_coupons_enabled: boolean;
          pending_charge_buffer_hours: number;
          public_signup_open: boolean;
          purge_after_days: number;
          sac: string;
          storage_quota_bytes: number;
          supplier_gstin: string | null;
          supplier_legal_name: string | null;
          supplier_state: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          ai_features?: NonNullable<Json>;
          api_v1_enabled?: boolean;
          credit_notes_reported_through_fy?: string | null;
          enabled_specialties?: string[];
          gst_retention_months?: number;
          id?: boolean;
          lock_window_days?: number;
          log_retention_days?: number;
          offer_coupons_enabled?: boolean;
          pending_charge_buffer_hours?: number;
          public_signup_open?: boolean;
          purge_after_days?: number;
          sac?: string;
          storage_quota_bytes?: number;
          supplier_gstin?: string | null;
          supplier_legal_name?: string | null;
          supplier_state?: string | null;
          updated_at?: string;
        };
        Update: {
          ai_features?: NonNullable<Json>;
          api_v1_enabled?: boolean;
          credit_notes_reported_through_fy?: string | null;
          enabled_specialties?: string[];
          gst_retention_months?: number;
          id?: boolean;
          lock_window_days?: number;
          log_retention_days?: number;
          offer_coupons_enabled?: boolean;
          pending_charge_buffer_hours?: number;
          public_signup_open?: boolean;
          purge_after_days?: number;
          sac?: string;
          storage_quota_bytes?: number;
          supplier_gstin?: string | null;
          supplier_legal_name?: string | null;
          supplier_state?: string | null;
          updated_at?: string;
        };
        Relationships: [];
      };
      prescription_items: {
        Row: {
          allergy_override: Json | null;
          cdci_brand_id: string | null;
          cdci_generic_id: string | null;
          created_at: string;
          dosage: string;
          dose_form: string | null;
          duration: string;
          generic_name: string | null;
          id: string;
          medicine_name: string;
          prescription_id: string;
          sort_order: number;
          special_instructions: string | null;
          tenant_id: string;
          timing: string | null;
        };
        ComputedFields: never;
        Insert: {
          allergy_override?: Json | null;
          cdci_brand_id?: string | null;
          cdci_generic_id?: string | null;
          created_at?: string;
          dosage: string;
          dose_form?: string | null;
          duration: string;
          generic_name?: string | null;
          id?: string;
          medicine_name: string;
          prescription_id: string;
          sort_order?: number;
          special_instructions?: string | null;
          tenant_id: string;
          timing?: string | null;
        };
        Update: {
          allergy_override?: Json | null;
          cdci_brand_id?: string | null;
          cdci_generic_id?: string | null;
          created_at?: string;
          dosage?: string;
          dose_form?: string | null;
          duration?: string;
          generic_name?: string | null;
          id?: string;
          medicine_name?: string;
          prescription_id?: string;
          sort_order?: number;
          special_instructions?: string | null;
          tenant_id?: string;
          timing?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "prescription_items_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "prescription_items_tenant_prescription_fkey";
            columns: ["tenant_id", "prescription_id"];
            isOneToOne: false;
            referencedRelation: "prescriptions";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      prescriptions: {
        Row: {
          amendment_reason: string | null;
          created_at: string;
          doctor_id: string;
          id: string;
          letterhead_mode: string;
          paper_size: string;
          patient_id: string;
          pdf_sha256: string | null;
          pdf_storage_path: string | null;
          signature_id: string | null;
          signature_mode: string | null;
          signed_at: string | null;
          status: string;
          tenant_id: string;
          updated_at: string;
          version: number;
          visit_id: string;
        };
        ComputedFields: never;
        Insert: {
          amendment_reason?: string | null;
          created_at?: string;
          doctor_id: string;
          id?: string;
          letterhead_mode?: string;
          paper_size?: string;
          patient_id: string;
          pdf_sha256?: string | null;
          pdf_storage_path?: string | null;
          signature_id?: string | null;
          signature_mode?: string | null;
          signed_at?: string | null;
          status?: string;
          tenant_id: string;
          updated_at?: string;
          version?: number;
          visit_id: string;
        };
        Update: {
          amendment_reason?: string | null;
          created_at?: string;
          doctor_id?: string;
          id?: string;
          letterhead_mode?: string;
          paper_size?: string;
          patient_id?: string;
          pdf_sha256?: string | null;
          pdf_storage_path?: string | null;
          signature_id?: string | null;
          signature_mode?: string | null;
          signed_at?: string | null;
          status?: string;
          tenant_id?: string;
          updated_at?: string;
          version?: number;
          visit_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "prescriptions_signature_fkey";
            columns: ["tenant_id", "doctor_id", "signature_id"];
            isOneToOne: false;
            referencedRelation: "doctor_signatures";
            referencedColumns: ["tenant_id", "user_id", "id"];
          },
          {
            foreignKeyName: "prescriptions_tenant_doctor_fkey";
            columns: ["doctor_id", "tenant_id"];
            isOneToOne: false;
            referencedRelation: "memberships";
            referencedColumns: ["user_id", "tenant_id"];
          },
          {
            foreignKeyName: "prescriptions_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "prescriptions_tenant_patient_fkey";
            columns: ["tenant_id", "patient_id"];
            isOneToOne: false;
            referencedRelation: "patients";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "prescriptions_tenant_visit_fkey";
            columns: ["tenant_id", "visit_id"];
            isOneToOne: false;
            referencedRelation: "visits";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      privacy_requests: {
        Row: {
          cooloff_until: string | null;
          decided_at: string | null;
          decided_by: string | null;
          decision: string | null;
          decision_reason: string | null;
          due_at: string;
          executed_at: string | null;
          execution: Json | null;
          id: string;
          kind: string;
          note: string | null;
          patient_id: string;
          received_at: string;
          requested_by: string;
          status: string;
          tenant_id: string;
          withdrawn_at: string | null;
          withdrawn_by: string | null;
        };
        ComputedFields: never;
        Insert: {
          cooloff_until?: string | null;
          decided_at?: string | null;
          decided_by?: string | null;
          decision?: string | null;
          decision_reason?: string | null;
          due_at: string;
          executed_at?: string | null;
          execution?: Json | null;
          id?: string;
          kind: string;
          note?: string | null;
          patient_id: string;
          received_at?: string;
          requested_by: string;
          status?: string;
          tenant_id: string;
          withdrawn_at?: string | null;
          withdrawn_by?: string | null;
        };
        Update: {
          cooloff_until?: string | null;
          decided_at?: string | null;
          decided_by?: string | null;
          decision?: string | null;
          decision_reason?: string | null;
          due_at?: string;
          executed_at?: string | null;
          execution?: Json | null;
          id?: string;
          kind?: string;
          note?: string | null;
          patient_id?: string;
          received_at?: string;
          requested_by?: string;
          status?: string;
          tenant_id?: string;
          withdrawn_at?: string | null;
          withdrawn_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "privacy_requests_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "privacy_requests_tenant_id_patient_id_fkey";
            columns: ["tenant_id", "patient_id"];
            isOneToOne: false;
            referencedRelation: "patients";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      purge_batches: {
        Row: {
          approval_reason: string | null;
          approved_at: string | null;
          approved_by: string | null;
          cancelled_reason: string | null;
          completed_at: string | null;
          created_by: string;
          dry_run: NonNullable<Json>;
          dry_run_at: string;
          id: string;
          override_reason: string | null;
          status: string;
          tenants: string[];
        };
        ComputedFields: never;
        Insert: {
          approval_reason?: string | null;
          approved_at?: string | null;
          approved_by?: string | null;
          cancelled_reason?: string | null;
          completed_at?: string | null;
          created_by: string;
          dry_run: NonNullable<Json>;
          dry_run_at?: string;
          id?: string;
          override_reason?: string | null;
          status?: string;
          tenants: string[];
        };
        Update: {
          approval_reason?: string | null;
          approved_at?: string | null;
          approved_by?: string | null;
          cancelled_reason?: string | null;
          completed_at?: string | null;
          created_by?: string;
          dry_run?: NonNullable<Json>;
          dry_run_at?: string;
          id?: string;
          override_reason?: string | null;
          status?: string;
          tenants?: string[];
        };
        Relationships: [];
      };
      queue_token_counters: {
        Row: {
          date: string;
          last_token: number;
          tenant_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          date: string;
          last_token: number;
          tenant_id: string;
          updated_at?: string;
        };
        Update: {
          date?: string;
          last_token?: number;
          tenant_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "queue_token_counters_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      queue_tokens: {
        Row: {
          called_at: string | null;
          completed_at: string | null;
          created_at: string;
          date: string;
          id: string;
          location_id: string;
          priority: string;
          tenant_id: string;
          token_number: number;
          visit_id: string;
        };
        ComputedFields: never;
        Insert: {
          called_at?: string | null;
          completed_at?: string | null;
          created_at?: string;
          date: string;
          id?: string;
          location_id?: string;
          priority?: string;
          tenant_id: string;
          token_number: number;
          visit_id: string;
        };
        Update: {
          called_at?: string | null;
          completed_at?: string | null;
          created_at?: string;
          date?: string;
          id?: string;
          location_id?: string;
          priority?: string;
          tenant_id?: string;
          token_number?: number;
          visit_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "queue_tokens_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "queue_tokens_tenant_location_fkey";
            columns: ["tenant_id", "location_id"];
            isOneToOne: false;
            referencedRelation: "clinic_locations";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "queue_tokens_tenant_visit_fkey";
            columns: ["tenant_id", "visit_id"];
            isOneToOne: false;
            referencedRelation: "visits";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      reference_catalogues: {
        Row: {
          catalogue: string;
          changed_at: string;
          version: string;
        };
        ComputedFields: never;
        Insert: {
          catalogue: string;
          changed_at: string;
          version: string;
        };
        Update: {
          catalogue?: string;
          changed_at?: string;
          version?: string;
        };
        Relationships: [];
      };
      referrals: {
        Row: {
          acknowledged_at: string | null;
          active_medications_snapshot: Json | null;
          clinical_summary: string | null;
          closed_by: string | null;
          closure_notes: string | null;
          completed_at: string | null;
          consented_history_snapshot: Json | null;
          created_at: string;
          id: string;
          investigations_advised: string[] | null;
          letterhead_mode: string;
          patient_consents_history_sharing: boolean;
          patient_id: string;
          pdf_storage_path: string | null;
          provisional_diagnosis: string | null;
          reason_for_referral: string;
          referral_type: string;
          referred_to_contact: string | null;
          referred_to_facility: string | null;
          referred_to_name: string;
          referred_to_specialty: string | null;
          referring_doctor_id: string;
          sent_at: string;
          status: string;
          target_doctor_id: string | null;
          target_tenant_id: string | null;
          tenant_id: string;
          updated_at: string;
          urgency: string;
          visit_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          acknowledged_at?: string | null;
          active_medications_snapshot?: Json | null;
          clinical_summary?: string | null;
          closed_by?: string | null;
          closure_notes?: string | null;
          completed_at?: string | null;
          consented_history_snapshot?: Json | null;
          created_at?: string;
          id?: string;
          investigations_advised?: string[] | null;
          letterhead_mode?: string;
          patient_consents_history_sharing?: boolean;
          patient_id: string;
          pdf_storage_path?: string | null;
          provisional_diagnosis?: string | null;
          reason_for_referral: string;
          referral_type: string;
          referred_to_contact?: string | null;
          referred_to_facility?: string | null;
          referred_to_name: string;
          referred_to_specialty?: string | null;
          referring_doctor_id: string;
          sent_at?: string;
          status?: string;
          target_doctor_id?: string | null;
          target_tenant_id?: string | null;
          tenant_id: string;
          updated_at?: string;
          urgency?: string;
          visit_id?: string | null;
        };
        Update: {
          acknowledged_at?: string | null;
          active_medications_snapshot?: Json | null;
          clinical_summary?: string | null;
          closed_by?: string | null;
          closure_notes?: string | null;
          completed_at?: string | null;
          consented_history_snapshot?: Json | null;
          created_at?: string;
          id?: string;
          investigations_advised?: string[] | null;
          letterhead_mode?: string;
          patient_consents_history_sharing?: boolean;
          patient_id?: string;
          pdf_storage_path?: string | null;
          provisional_diagnosis?: string | null;
          reason_for_referral?: string;
          referral_type?: string;
          referred_to_contact?: string | null;
          referred_to_facility?: string | null;
          referred_to_name?: string;
          referred_to_specialty?: string | null;
          referring_doctor_id?: string;
          sent_at?: string;
          status?: string;
          target_doctor_id?: string | null;
          target_tenant_id?: string | null;
          tenant_id?: string;
          updated_at?: string;
          urgency?: string;
          visit_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "referrals_target_tenant_id_fkey";
            columns: ["target_tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "referrals_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "referrals_tenant_patient_fkey";
            columns: ["tenant_id", "patient_id"];
            isOneToOne: false;
            referencedRelation: "patients";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "referrals_tenant_referring_doctor_fkey";
            columns: ["referring_doctor_id", "tenant_id"];
            isOneToOne: false;
            referencedRelation: "memberships";
            referencedColumns: ["user_id", "tenant_id"];
          },
          {
            foreignKeyName: "referrals_tenant_visit_fkey";
            columns: ["tenant_id", "visit_id"];
            isOneToOne: false;
            referencedRelation: "visits";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      saas_invoices: {
        Row: {
          buyer: NonNullable<Json>;
          cgst_paise: number;
          coupon_redemption_id: string | null;
          created_at: string;
          credit_note_of: string | null;
          discount_label: string | null;
          discount_paise: number;
          doc_type: string;
          fy: string;
          gross_paise: number;
          id: string;
          igst_paise: number;
          issued_at: string;
          number: string;
          payment_id: string | null;
          pdf_sha256: string;
          period_end: string | null;
          period_start: string | null;
          place_of_supply: string;
          sac: string;
          seq: number;
          series: string;
          sgst_paise: number;
          supplier: NonNullable<Json>;
          tax_rate_bp: number;
          taxable_paise: number;
          tenant_id: string;
          total_paise: number;
        };
        ComputedFields: never;
        Insert: {
          buyer: NonNullable<Json>;
          cgst_paise?: number;
          coupon_redemption_id?: string | null;
          created_at?: string;
          credit_note_of?: string | null;
          discount_label?: string | null;
          discount_paise?: number;
          doc_type: string;
          fy: string;
          gross_paise: number;
          id?: string;
          igst_paise?: number;
          issued_at: string;
          number: string;
          payment_id?: string | null;
          pdf_sha256: string;
          period_end?: string | null;
          period_start?: string | null;
          place_of_supply: string;
          sac: string;
          seq: number;
          series: string;
          sgst_paise?: number;
          supplier: NonNullable<Json>;
          tax_rate_bp: number;
          taxable_paise: number;
          tenant_id: string;
          total_paise: number;
        };
        Update: {
          buyer?: NonNullable<Json>;
          cgst_paise?: number;
          coupon_redemption_id?: string | null;
          created_at?: string;
          credit_note_of?: string | null;
          discount_label?: string | null;
          discount_paise?: number;
          doc_type?: string;
          fy?: string;
          gross_paise?: number;
          id?: string;
          igst_paise?: number;
          issued_at?: string;
          number?: string;
          payment_id?: string | null;
          pdf_sha256?: string;
          period_end?: string | null;
          period_start?: string | null;
          place_of_supply?: string;
          sac?: string;
          seq?: number;
          series?: string;
          sgst_paise?: number;
          supplier?: NonNullable<Json>;
          tax_rate_bp?: number;
          taxable_paise?: number;
          tenant_id?: string;
          total_paise?: number;
        };
        Relationships: [
          {
            foreignKeyName: "saas_invoices_credit_note_of_fkey";
            columns: ["credit_note_of"];
            isOneToOne: false;
            referencedRelation: "saas_invoices";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "saas_invoices_payment_id_fkey";
            columns: ["payment_id"];
            isOneToOne: false;
            referencedRelation: "saas_payments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "saas_invoices_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      saas_payments: {
        Row: {
          amount_paise: number;
          captured_at: string | null;
          created_at: string;
          currency: string;
          id: string;
          method: string | null;
          provider: string;
          provider_payment_id: string;
          provider_subscription_id: string | null;
          refunded_paise: number;
          status: string;
          tenant_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          amount_paise: number;
          captured_at?: string | null;
          created_at?: string;
          currency?: string;
          id?: string;
          method?: string | null;
          provider?: string;
          provider_payment_id: string;
          provider_subscription_id?: string | null;
          refunded_paise?: number;
          status: string;
          tenant_id: string;
          updated_at?: string;
        };
        Update: {
          amount_paise?: number;
          captured_at?: string | null;
          created_at?: string;
          currency?: string;
          id?: string;
          method?: string | null;
          provider?: string;
          provider_payment_id?: string;
          provider_subscription_id?: string | null;
          refunded_paise?: number;
          status?: string;
          tenant_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "saas_payments_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      schedule_blocks: {
        Row: {
          all_day: boolean | null;
          created_at: string;
          created_by: string;
          doctor_id: string | null;
          end_time: string;
          id: string;
          reason: string | null;
          start_time: string;
          tenant_id: string;
        };
        ComputedFields: never;
        Insert: {
          all_day?: boolean | null;
          created_at?: string;
          created_by: string;
          doctor_id?: string | null;
          end_time: string;
          id?: string;
          reason?: string | null;
          start_time: string;
          tenant_id: string;
        };
        Update: {
          all_day?: boolean | null;
          created_at?: string;
          created_by?: string;
          doctor_id?: string | null;
          end_time?: string;
          id?: string;
          reason?: string | null;
          start_time?: string;
          tenant_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "schedule_blocks_tenant_doctor_fkey";
            columns: ["doctor_id", "tenant_id"];
            isOneToOne: false;
            referencedRelation: "memberships";
            referencedColumns: ["user_id", "tenant_id"];
          },
          {
            foreignKeyName: "schedule_blocks_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      subscription_events: {
        Row: {
          actor_id: string | null;
          actor_type: string;
          from_status: string | null;
          id: string;
          occurred_at: string;
          payload: NonNullable<Json>;
          provider_event_id: string | null;
          reason: string | null;
          subject: string;
          tenant_id: string;
          to_status: string | null;
          type: string;
        };
        ComputedFields: never;
        Insert: {
          actor_id?: string | null;
          actor_type: string;
          from_status?: string | null;
          id?: string;
          occurred_at?: string;
          payload?: NonNullable<Json>;
          provider_event_id?: string | null;
          reason?: string | null;
          subject?: string;
          tenant_id: string;
          to_status?: string | null;
          type: string;
        };
        Update: {
          actor_id?: string | null;
          actor_type?: string;
          from_status?: string | null;
          id?: string;
          occurred_at?: string;
          payload?: NonNullable<Json>;
          provider_event_id?: string | null;
          reason?: string | null;
          subject?: string;
          tenant_id?: string;
          to_status?: string | null;
          type?: string;
        };
        Relationships: [
          {
            foreignKeyName: "subscription_events_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      tenant_ai_settings: {
        Row: {
          accepted_at: string | null;
          accepted_by: string | null;
          accepted_terms_version: string | null;
          enabled: boolean;
          tenant_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          accepted_at?: string | null;
          accepted_by?: string | null;
          accepted_terms_version?: string | null;
          enabled?: boolean;
          tenant_id: string;
          updated_at?: string;
        };
        Update: {
          accepted_at?: string | null;
          accepted_by?: string | null;
          accepted_terms_version?: string | null;
          enabled?: boolean;
          tenant_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "tenant_ai_settings_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: true;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      tenant_api_settings: {
        Row: {
          api_enabled: boolean;
          tenant_id: string;
          updated_at: string;
          updated_by: string | null;
        };
        ComputedFields: never;
        Insert: {
          api_enabled?: boolean;
          tenant_id: string;
          updated_at?: string;
          updated_by?: string | null;
        };
        Update: {
          api_enabled?: boolean;
          tenant_id?: string;
          updated_at?: string;
          updated_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "tenant_api_settings_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: true;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      tenant_deletion_requests: {
        Row: {
          purge_after: string;
          requested_at: string;
          requested_by: string;
          tenant_id: string;
        };
        ComputedFields: never;
        Insert: {
          purge_after: string;
          requested_at?: string;
          requested_by: string;
          tenant_id: string;
        };
        Update: {
          purge_after?: string;
          requested_at?: string;
          requested_by?: string;
          tenant_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "tenant_deletion_requests_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: true;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      tenant_entitlement_overrides: {
        Row: {
          created_at: string;
          enabled: boolean;
          expires_at: string | null;
          granted_by: string | null;
          id: string;
          key: string;
          limit_value: number | null;
          reason: string;
          tenant_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          enabled: boolean;
          expires_at?: string | null;
          granted_by?: string | null;
          id?: string;
          key: string;
          limit_value?: number | null;
          reason: string;
          tenant_id: string;
        };
        Update: {
          created_at?: string;
          enabled?: boolean;
          expires_at?: string | null;
          granted_by?: string | null;
          id?: string;
          key?: string;
          limit_value?: number | null;
          reason?: string;
          tenant_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "tenant_entitlement_overrides_key_fkey";
            columns: ["key"];
            isOneToOne: false;
            referencedRelation: "entitlement_keys";
            referencedColumns: ["key"];
          },
          {
            foreignKeyName: "tenant_entitlement_overrides_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      tenant_exports: {
        Row: {
          bytes: number;
          completed_at: string | null;
          created_at: string;
          error_code: string | null;
          expires_at: string | null;
          id: string;
          parts: NonNullable<Json>;
          progress: NonNullable<Json>;
          requested_by: string | null;
          started_at: string | null;
          status: string;
          tenant_id: string;
          trigger: string;
        };
        ComputedFields: never;
        Insert: {
          bytes?: number;
          completed_at?: string | null;
          created_at?: string;
          error_code?: string | null;
          expires_at?: string | null;
          id?: string;
          parts?: NonNullable<Json>;
          progress?: NonNullable<Json>;
          requested_by?: string | null;
          started_at?: string | null;
          status?: string;
          tenant_id: string;
          trigger?: string;
        };
        Update: {
          bytes?: number;
          completed_at?: string | null;
          created_at?: string;
          error_code?: string | null;
          expires_at?: string | null;
          id?: string;
          parts?: NonNullable<Json>;
          progress?: NonNullable<Json>;
          requested_by?: string | null;
          started_at?: string | null;
          status?: string;
          tenant_id?: string;
          trigger?: string;
        };
        Relationships: [
          {
            foreignKeyName: "tenant_exports_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      tenant_messaging_config: {
        Row: {
          auto_lab_share: boolean;
          auto_prescription_share: boolean;
          auto_receipt_share: boolean;
          auto_reminder_hours: number;
          created_at: string;
          id: string;
          messages_sent_this_month: number;
          monthly_quota: number;
          quiet_hours_enabled: boolean;
          quiet_hours_end: string;
          quiet_hours_start: string;
          quota_warning_sent_at: string | null;
          quota_warning_threshold: number;
          reminder_credits: number;
          reminder_credits_month: string | null;
          reminder_windows_h: number[];
          reminders_enabled: boolean;
          sms_enabled: boolean;
          tenant_id: string;
          updated_at: string;
          whatsapp_enabled: boolean;
        };
        ComputedFields: never;
        Insert: {
          auto_lab_share?: boolean;
          auto_prescription_share?: boolean;
          auto_receipt_share?: boolean;
          auto_reminder_hours?: number;
          created_at?: string;
          id?: string;
          messages_sent_this_month?: number;
          monthly_quota?: number;
          quiet_hours_enabled?: boolean;
          quiet_hours_end?: string;
          quiet_hours_start?: string;
          quota_warning_sent_at?: string | null;
          quota_warning_threshold?: number;
          reminder_credits?: number;
          reminder_credits_month?: string | null;
          reminder_windows_h?: number[];
          reminders_enabled?: boolean;
          sms_enabled?: boolean;
          tenant_id: string;
          updated_at?: string;
          whatsapp_enabled?: boolean;
        };
        Update: {
          auto_lab_share?: boolean;
          auto_prescription_share?: boolean;
          auto_receipt_share?: boolean;
          auto_reminder_hours?: number;
          created_at?: string;
          id?: string;
          messages_sent_this_month?: number;
          monthly_quota?: number;
          quiet_hours_enabled?: boolean;
          quiet_hours_end?: string;
          quiet_hours_start?: string;
          quota_warning_sent_at?: string | null;
          quota_warning_threshold?: number;
          reminder_credits?: number;
          reminder_credits_month?: string | null;
          reminder_windows_h?: number[];
          reminders_enabled?: boolean;
          sms_enabled?: boolean;
          tenant_id?: string;
          updated_at?: string;
          whatsapp_enabled?: boolean;
        };
        Relationships: [
          {
            foreignKeyName: "tenant_messaging_config_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: true;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      tenant_retention_settings: {
        Row: {
          clinical_years: number;
          tenant_id: string;
          updated_at: string;
          updated_by: string | null;
        };
        ComputedFields: never;
        Insert: {
          clinical_years?: number;
          tenant_id: string;
          updated_at?: string;
          updated_by?: string | null;
        };
        Update: {
          clinical_years?: number;
          tenant_id?: string;
          updated_at?: string;
          updated_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "tenant_retention_settings_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: true;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      tenant_subscriptions: {
        Row: {
          access_ends_at: string | null;
          archive_at: string | null;
          archived_at: string | null;
          cancel_at_period_end: boolean;
          cancel_source: string | null;
          canceled_at: string | null;
          checkout_started_at: string | null;
          comp_until: string | null;
          created_at: string;
          current_period_end: string | null;
          current_period_start: string | null;
          expired_at: string | null;
          funded_by: string | null;
          funded_until: string | null;
          grace_until: string | null;
          halted_at: string | null;
          mandate_authenticated_at: string | null;
          mandate_display: string | null;
          mandate_max_paise: number | null;
          mandate_method: string | null;
          mandate_revoked_at: string | null;
          past_due_since: string | null;
          pending_mode: string | null;
          pending_provider_subscription_id: string | null;
          pending_started_at: string | null;
          plan_price_id: string | null;
          provider: string;
          provider_customer_id: string | null;
          provider_paid_count: number;
          provider_status: string | null;
          provider_subscription_id: string | null;
          provider_synced_at: string | null;
          purge_at: string | null;
          purged_at: string | null;
          status: string;
          tenant_id: string;
          trial_consumed: boolean;
          trial_eligible: boolean;
          trial_end: string | null;
          trial_start: string | null;
          updated_at: string;
          version: number;
        };
        ComputedFields: never;
        Insert: {
          access_ends_at?: string | null;
          archive_at?: string | null;
          archived_at?: string | null;
          cancel_at_period_end?: boolean;
          cancel_source?: string | null;
          canceled_at?: string | null;
          checkout_started_at?: string | null;
          comp_until?: string | null;
          created_at?: string;
          current_period_end?: string | null;
          current_period_start?: string | null;
          expired_at?: string | null;
          funded_by?: string | null;
          funded_until?: string | null;
          grace_until?: string | null;
          halted_at?: string | null;
          mandate_authenticated_at?: string | null;
          mandate_display?: string | null;
          mandate_max_paise?: number | null;
          mandate_method?: string | null;
          mandate_revoked_at?: string | null;
          past_due_since?: string | null;
          pending_mode?: string | null;
          pending_provider_subscription_id?: string | null;
          pending_started_at?: string | null;
          plan_price_id?: string | null;
          provider?: string;
          provider_customer_id?: string | null;
          provider_paid_count?: number;
          provider_status?: string | null;
          provider_subscription_id?: string | null;
          provider_synced_at?: string | null;
          purge_at?: string | null;
          purged_at?: string | null;
          status?: string;
          tenant_id: string;
          trial_consumed?: boolean;
          trial_eligible?: boolean;
          trial_end?: string | null;
          trial_start?: string | null;
          updated_at?: string;
          version?: number;
        };
        Update: {
          access_ends_at?: string | null;
          archive_at?: string | null;
          archived_at?: string | null;
          cancel_at_period_end?: boolean;
          cancel_source?: string | null;
          canceled_at?: string | null;
          checkout_started_at?: string | null;
          comp_until?: string | null;
          created_at?: string;
          current_period_end?: string | null;
          current_period_start?: string | null;
          expired_at?: string | null;
          funded_by?: string | null;
          funded_until?: string | null;
          grace_until?: string | null;
          halted_at?: string | null;
          mandate_authenticated_at?: string | null;
          mandate_display?: string | null;
          mandate_max_paise?: number | null;
          mandate_method?: string | null;
          mandate_revoked_at?: string | null;
          past_due_since?: string | null;
          pending_mode?: string | null;
          pending_provider_subscription_id?: string | null;
          pending_started_at?: string | null;
          plan_price_id?: string | null;
          provider?: string;
          provider_customer_id?: string | null;
          provider_paid_count?: number;
          provider_status?: string | null;
          provider_subscription_id?: string | null;
          provider_synced_at?: string | null;
          purge_at?: string | null;
          purged_at?: string | null;
          status?: string;
          tenant_id?: string;
          trial_consumed?: boolean;
          trial_eligible?: boolean;
          trial_end?: string | null;
          trial_start?: string | null;
          updated_at?: string;
          version?: number;
        };
        Relationships: [
          {
            foreignKeyName: "tenant_subscriptions_plan_price_id_fkey";
            columns: ["plan_price_id"];
            isOneToOne: false;
            referencedRelation: "plan_prices";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "tenant_subscriptions_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: true;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
      tenants: {
        Row: {
          accepted_payment_methods: string[] | null;
          address: string | null;
          clinical_establishment_reg_no: string | null;
          created_at: string;
          default_consultation_fee: number | null;
          default_followup_fee: number | null;
          doctor_bill_items_enabled: boolean;
          drug_license_no: string | null;
          email: string | null;
          gstin: string | null;
          id: string;
          letterhead_bottom_margin: number | null;
          letterhead_top_margin: number | null;
          logo_path: string | null;
          logo_sha256: string | null;
          logo_url: string | null;
          name: string;
          owner_is_practicing_doctor: boolean | null;
          phone: string | null;
          purged_at: string | null;
          referral_directory_listed: boolean;
          registration_number: string | null;
          rx_letterhead_mode: string;
          rx_paper_size: string;
          specialties: string[] | null;
          state_medical_council_reg_no: string | null;
          timezone: string;
          updated_at: string;
          working_hours: Json | null;
        };
        ComputedFields: never;
        Insert: {
          accepted_payment_methods?: string[] | null;
          address?: string | null;
          clinical_establishment_reg_no?: string | null;
          created_at?: string;
          default_consultation_fee?: number | null;
          default_followup_fee?: number | null;
          doctor_bill_items_enabled?: boolean;
          drug_license_no?: string | null;
          email?: string | null;
          gstin?: string | null;
          id?: string;
          letterhead_bottom_margin?: number | null;
          letterhead_top_margin?: number | null;
          logo_path?: string | null;
          logo_sha256?: string | null;
          logo_url?: string | null;
          name: string;
          owner_is_practicing_doctor?: boolean | null;
          phone?: string | null;
          purged_at?: string | null;
          referral_directory_listed?: boolean;
          registration_number?: string | null;
          rx_letterhead_mode?: string;
          rx_paper_size?: string;
          specialties?: string[] | null;
          state_medical_council_reg_no?: string | null;
          timezone?: string;
          updated_at?: string;
          working_hours?: Json | null;
        };
        Update: {
          accepted_payment_methods?: string[] | null;
          address?: string | null;
          clinical_establishment_reg_no?: string | null;
          created_at?: string;
          default_consultation_fee?: number | null;
          default_followup_fee?: number | null;
          doctor_bill_items_enabled?: boolean;
          drug_license_no?: string | null;
          email?: string | null;
          gstin?: string | null;
          id?: string;
          letterhead_bottom_margin?: number | null;
          letterhead_top_margin?: number | null;
          logo_path?: string | null;
          logo_sha256?: string | null;
          logo_url?: string | null;
          name?: string;
          owner_is_practicing_doctor?: boolean | null;
          phone?: string | null;
          purged_at?: string | null;
          referral_directory_listed?: boolean;
          registration_number?: string | null;
          rx_letterhead_mode?: string;
          rx_paper_size?: string;
          specialties?: string[] | null;
          state_medical_council_reg_no?: string | null;
          timezone?: string;
          updated_at?: string;
          working_hours?: Json | null;
        };
        Relationships: [];
      };
      visit_revisions: {
        Row: {
          amended_at: string;
          amended_by: string;
          amendment_reason: string;
          id: string;
          revision_number: number;
          snapshot: NonNullable<Json>;
          tenant_id: string;
          visit_id: string;
        };
        ComputedFields: never;
        Insert: {
          amended_at?: string;
          amended_by: string;
          amendment_reason: string;
          id?: string;
          revision_number: number;
          snapshot: NonNullable<Json>;
          tenant_id: string;
          visit_id: string;
        };
        Update: {
          amended_at?: string;
          amended_by?: string;
          amendment_reason?: string;
          id?: string;
          revision_number?: number;
          snapshot?: NonNullable<Json>;
          tenant_id?: string;
          visit_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "visit_revisions_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "visit_revisions_tenant_visit_fkey";
            columns: ["tenant_id", "visit_id"];
            isOneToOne: false;
            referencedRelation: "visits";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      visits: {
        Row: {
          booked_outside_hours: boolean;
          created_at: string;
          created_by: string;
          current_revision: number;
          doctor_id: string;
          estimated_duration_minutes: number;
          id: string;
          is_overbooked: boolean;
          location_id: string;
          metadata: NonNullable<Json>;
          origin_type: string;
          patient_id: string;
          reason_for_visit: string | null;
          row_version: number;
          scheduled_at: string | null;
          signed_at: string | null;
          signed_by: string | null;
          specialty: string;
          status: string;
          tenant_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          booked_outside_hours?: boolean;
          created_at?: string;
          created_by: string;
          current_revision?: number;
          doctor_id: string;
          estimated_duration_minutes?: number;
          id?: string;
          is_overbooked?: boolean;
          location_id?: string;
          metadata?: NonNullable<Json>;
          origin_type: string;
          patient_id: string;
          reason_for_visit?: string | null;
          row_version?: number;
          scheduled_at?: string | null;
          signed_at?: string | null;
          signed_by?: string | null;
          specialty?: string;
          status?: string;
          tenant_id: string;
          updated_at?: string;
        };
        Update: {
          booked_outside_hours?: boolean;
          created_at?: string;
          created_by?: string;
          current_revision?: number;
          doctor_id?: string;
          estimated_duration_minutes?: number;
          id?: string;
          is_overbooked?: boolean;
          location_id?: string;
          metadata?: NonNullable<Json>;
          origin_type?: string;
          patient_id?: string;
          reason_for_visit?: string | null;
          row_version?: number;
          scheduled_at?: string | null;
          signed_at?: string | null;
          signed_by?: string | null;
          specialty?: string;
          status?: string;
          tenant_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "visits_tenant_doctor_fkey";
            columns: ["doctor_id", "tenant_id"];
            isOneToOne: false;
            referencedRelation: "memberships";
            referencedColumns: ["user_id", "tenant_id"];
          },
          {
            foreignKeyName: "visits_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "visits_tenant_location_fkey";
            columns: ["tenant_id", "location_id"];
            isOneToOne: false;
            referencedRelation: "clinic_locations";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "visits_tenant_patient_fkey";
            columns: ["tenant_id", "patient_id"];
            isOneToOne: false;
            referencedRelation: "patients";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "visits_tenant_signed_by_fkey";
            columns: ["signed_by", "tenant_id"];
            isOneToOne: false;
            referencedRelation: "memberships";
            referencedColumns: ["user_id", "tenant_id"];
          },
        ];
      };
      waitlist_entries: {
        Row: {
          created_at: string;
          created_by: string;
          doctor_id: string | null;
          id: string;
          notes: string | null;
          patient_id: string;
          priority: number;
          promoted_visit_id: string | null;
          status: string;
          target_date: string;
          tenant_id: string;
          time_window: string | null;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          created_by: string;
          doctor_id?: string | null;
          id?: string;
          notes?: string | null;
          patient_id: string;
          priority?: number;
          promoted_visit_id?: string | null;
          status?: string;
          target_date: string;
          tenant_id: string;
          time_window?: string | null;
        };
        Update: {
          created_at?: string;
          created_by?: string;
          doctor_id?: string | null;
          id?: string;
          notes?: string | null;
          patient_id?: string;
          priority?: number;
          promoted_visit_id?: string | null;
          status?: string;
          target_date?: string;
          tenant_id?: string;
          time_window?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "waitlist_entries_tenant_doctor_fkey";
            columns: ["doctor_id", "tenant_id"];
            isOneToOne: false;
            referencedRelation: "memberships";
            referencedColumns: ["user_id", "tenant_id"];
          },
          {
            foreignKeyName: "waitlist_entries_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "waitlist_entries_tenant_patient_fkey";
            columns: ["tenant_id", "patient_id"];
            isOneToOne: false;
            referencedRelation: "patients";
            referencedColumns: ["tenant_id", "id"];
          },
          {
            foreignKeyName: "waitlist_entries_tenant_promoted_visit_fkey";
            columns: ["tenant_id", "promoted_visit_id"];
            isOneToOne: false;
            referencedRelation: "visits";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      webhook_delivery_queue: {
        Row: {
          created_at: string;
          delivered_at: string | null;
          duration_ms: number | null;
          event_key: string | null;
          event_type: string;
          id: string;
          last_error: string | null;
          max_retries: number;
          next_retry_at: string;
          payload: string;
          response_status: number | null;
          retry_count: number;
          status: string;
          subscription_id: string;
          tenant_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          delivered_at?: string | null;
          duration_ms?: number | null;
          event_key?: string | null;
          event_type: string;
          id?: string;
          last_error?: string | null;
          max_retries?: number;
          next_retry_at?: string;
          payload: string;
          response_status?: number | null;
          retry_count?: number;
          status?: string;
          subscription_id: string;
          tenant_id: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          delivered_at?: string | null;
          duration_ms?: number | null;
          event_key?: string | null;
          event_type?: string;
          id?: string;
          last_error?: string | null;
          max_retries?: number;
          next_retry_at?: string;
          payload?: string;
          response_status?: number | null;
          retry_count?: number;
          status?: string;
          subscription_id?: string;
          tenant_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "webhook_delivery_queue_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "webhook_delivery_queue_tenant_subscription_fkey";
            columns: ["tenant_id", "subscription_id"];
            isOneToOne: false;
            referencedRelation: "webhook_subscriptions";
            referencedColumns: ["tenant_id", "id"];
          },
        ];
      };
      webhook_subscriptions: {
        Row: {
          created_at: string;
          created_by: string | null;
          endpoint_url: string;
          event_types: string[];
          id: string;
          is_active: boolean;
          previous_secret_expires_at: string | null;
          previous_signing_secret: string | null;
          secret_last4: string | null;
          signing_secret: string;
          tenant_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          created_by?: string | null;
          endpoint_url: string;
          event_types: string[];
          id?: string;
          is_active?: boolean;
          previous_secret_expires_at?: string | null;
          previous_signing_secret?: string | null;
          secret_last4?: string | null;
          signing_secret: string;
          tenant_id: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          created_by?: string | null;
          endpoint_url?: string;
          event_types?: string[];
          id?: string;
          is_active?: boolean;
          previous_secret_expires_at?: string | null;
          previous_signing_secret?: string | null;
          secret_last4?: string | null;
          signing_secret?: string;
          tenant_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "webhook_subscriptions_tenant_id_fkey";
            columns: ["tenant_id"];
            isOneToOne: false;
            referencedRelation: "tenants";
            referencedColumns: ["id"];
          },
        ];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      activate_doctor_signature: {
        Args: { p_sha256: string; p_storage_path: string };
        Returns: Json;
      };
      add_invoice_item: {
        Args: {
          p_client_request_id: string;
          p_expected_version?: number;
          p_invoice_id: string;
          p_item: Json;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      add_to_waitlist: {
        Args: {
          p_client_request_id: string;
          p_doctor_id?: string;
          p_notes?: string;
          p_patient_id: string;
          p_priority?: number;
          p_target_date: string;
          p_tenant_id: string;
          p_time_window?: string;
        };
        Returns: Json;
      };
      ai_commit: { Args: { p_reservation: string }; Returns: number };
      ai_preflight: {
        Args: { p_feature: string; p_visit_id: string };
        Returns: string;
      };
      ai_record_call: {
        Args: {
          p_cost_estimate_paise: number;
          p_error_class: string;
          p_fabrication_drops: number;
          p_feature: string;
          p_input_tokens: number;
          p_latency_ms: number;
          p_model: string;
          p_output_tokens: number;
          p_prompt_version: string;
          p_reservation: string;
          p_status: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      ai_release: { Args: { p_reservation: string }; Returns: boolean };
      ai_reserve: {
        Args: { p_feature: string; p_timeout_s: number; p_visit_id: string };
        Returns: string;
      };
      api_key_create: {
        Args: {
          p_key_hash: string;
          p_key_prefix: string;
          p_last4: string;
          p_name: string;
          p_scopes: string[];
          p_tenant_id: string;
        };
        Returns: Json;
      };
      api_v1_appointments_list: {
        Args: {
          p_doctor_id?: string;
          p_from: string;
          p_key_hash: string;
          p_patient_id?: string;
          p_to: string;
        };
        Returns: Json;
      };
      api_v1_book: {
        Args: {
          p_doctor_id: string;
          p_duration_minutes?: number;
          p_idempotency_key: string;
          p_key_hash: string;
          p_new_patient?: Json;
          p_patient_id?: string;
          p_scheduled_at: string;
        };
        Returns: Json;
      };
      api_v1_cancel: {
        Args: {
          p_appointment_id: string;
          p_expected_version: number;
          p_idempotency_key: string;
          p_key_hash: string;
          p_reason?: string;
        };
        Returns: Json;
      };
      api_v1_patient_lookup: {
        Args: { p_key_hash: string; p_mobile: string };
        Returns: Json;
      };
      api_v1_reschedule: {
        Args: {
          p_appointment_id: string;
          p_expected_version: number;
          p_idempotency_key: string;
          p_key_hash: string;
          p_scheduled_at: string;
        };
        Returns: Json;
      };
      api_v1_set_enabled: {
        Args: { p_enabled: boolean; p_tenant_id: string };
        Returns: boolean;
      };
      api_v1_slots: {
        Args: {
          p_doctor_id: string;
          p_from: string;
          p_key_hash: string;
          p_to: string;
        };
        Returns: Json;
      };
      audit_seal_system: { Args: { p_now: string }; Returns: Json };
      available_slots: {
        Args: {
          p_date: string;
          p_doctor_id: string;
          p_exclude_visit_id?: string;
        };
        Returns: {
          slot_end: string;
          slot_start: string;
        }[];
      };
      backup_request_report_system: {
        Args: { p_id: string; p_note?: string; p_ok: boolean };
        Returns: undefined;
      };
      billing_begin_checkout_system:
        | {
            Args: {
              p_allow_unlinked_price: boolean;
              p_now: string;
              p_plan_price_id: string;
              p_provider_subscription_id: string;
              p_tenant: string;
            };
            Returns: Json;
          }
        | {
            Args: {
              p_allow_unlinked_price: boolean;
              p_now: string;
              p_plan_price_id: string;
              p_provider_subscription_id: string;
              p_redemption: string;
              p_tenant: string;
            };
            Returns: Json;
          };
      billing_cancel_queue_system: {
        Args: { p_action: string; p_now: string; p_sub: string };
        Returns: Json;
      };
      billing_collections: {
        Args: {
          p_cursor?: Json;
          p_filters?: Json;
          p_from: string;
          p_limit?: number;
          p_tenant_id: string;
          p_to: string;
        };
        Returns: Json;
      };
      billing_coupon_system: {
        Args: {
          p_action: string;
          p_args: Json;
          p_now: string;
          p_owner: string;
          p_tenant: string;
        };
        Returns: Json;
      };
      billing_housekeeping_system: {
        Args: {
          p_action: string;
          p_now: string;
          p_provider_subscription_id: string;
          p_tenant: string;
        };
        Returns: Json;
      };
      billing_notices_system: {
        Args: {
          p_action: string;
          p_due_on: string;
          p_notice: string;
          p_now: string;
          p_tenant: string;
        };
        Returns: Json;
      };
      billing_owner_command_system: {
        Args: {
          p_action: string;
          p_actor: string;
          p_args: Json;
          p_now: string;
          p_tenant: string;
        };
        Returns: Json;
      };
      billing_reconcile_system: {
        Args: {
          p_action: string;
          p_details: Json;
          p_now: string;
          p_tenant: string;
        };
        Returns: Json;
      };
      billing_record_payment_system: {
        Args: { p_now: string; p_snapshot: Json };
        Returns: Json;
      };
      billing_refund_system: {
        Args: {
          p_action: string;
          p_args: Json;
          p_now: string;
          p_refund: string;
        };
        Returns: Json;
      };
      billing_sync_apply_system: {
        Args: { p_event_id: string; p_now: string; p_snapshot: Json };
        Returns: Json;
      };
      billing_tick_system: { Args: { p_now: string }; Returns: Json };
      billing_webhook_record_system: {
        Args: {
          p_event_id: string;
          p_event_type: string;
          p_payload: Json;
          p_subscription_id: string;
        };
        Returns: Json;
      };
      cancel_clinic_deletion: {
        Args: Record<PropertyKey, never>;
        Returns: undefined;
      };
      cancel_invoice: {
        Args: {
          p_client_request_id: string;
          p_expected_version?: number;
          p_invoice_id: string;
          p_reason: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      cancel_visit: {
        Args: {
          p_client_request_id: string;
          p_expected_version?: number;
          p_notify?: boolean;
          p_promote_waitlist?: boolean;
          p_reason_code: string;
          p_reason_note?: string;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      change_member_role: {
        Args: { p_membership_id: string; p_role: string };
        Returns: {
          availability_schedule: Json | null;
          created_at: string;
          default_slot_duration_minutes: number | null;
          default_specialty: string | null;
          full_name: string | null;
          id: string;
          medical_council_reg_no: string | null;
          phone: string | null;
          qualifications: string | null;
          removed_at: string | null;
          removed_by: string | null;
          role: string;
          roles: string[];
          signature_url: string | null;
          status: string;
          tenant_id: string;
          user_id: string;
        };
        SetofOptions: {
          from: "*";
          to: "memberships";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      change_prescription: {
        Args: {
          p_changes: Json;
          p_client_request_id: string;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      check_in_visit: {
        Args: {
          p_client_request_id: string;
          p_expected_version?: number;
          p_priority: string;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      claim_jobs: {
        Args: {
          p_batch: number;
          p_kinds: string[];
          p_lease_seconds: number;
          p_per_tenant?: number;
          p_worker: string;
        };
        Returns: {
          attempts: number;
          claim_order: number;
          id: string;
          kind: string;
          lease_token: string;
          max_attempts: number;
          payload: Json;
          run_at: string;
          tenant_id: string;
        }[];
      };
      clear_clinic_logo: { Args: Record<PropertyKey, never>; Returns: Json };
      clinic_live_state: { Args: { p_tenant_id: string }; Returns: Json };
      collect_payment: {
        Args: {
          p_amount: number;
          p_client_request_id: string;
          p_discount?: number;
          p_expected_invoice_version?: number;
          p_items: Json;
          p_method: string;
          p_notes: string;
          p_reference: string;
          p_tax?: number;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      communication_metadata_strip_tokens: { Args: { p: Json }; Returns: Json };
      communication_payload_redact: { Args: { p: Json }; Returns: Json };
      communication_queue_apply_dlr: {
        Args: {
          p_at: string;
          p_external_message_id: string;
          p_reason_code: string;
          p_status: string;
        };
        Returns: Json;
      };
      communication_queue_claim: {
        Args: { p_id: string };
        Returns: {
          appointment_id: string | null;
          channel: string;
          created_at: string;
          created_by: string | null;
          dedupe_key: string | null;
          error_message: string | null;
          external_message_id: string | null;
          id: string;
          max_retries: number;
          message_type: string;
          metadata: Json | null;
          next_retry_at: string;
          patient_id: string | null;
          recipient_phone: string | null;
          recipient_user_id: string | null;
          retry_count: number;
          sent_at: string | null;
          status: string;
          template_id: string;
          template_params: NonNullable<Json>;
          tenant_id: string;
          updated_at: string;
        }[];
        SetofOptions: {
          from: "*";
          to: "communication_queue";
          isOneToOne: false;
          isSetofReturn: true;
        };
      };
      communication_queue_dead_letter: {
        Args: { p_error_code: string; p_id: string };
        Returns: undefined;
      };
      communication_queue_finish: {
        Args: {
          p_error: string;
          p_external_message_id: string;
          p_id: string;
          p_success: boolean;
        };
        Returns: {
          new_retry_count: number;
          new_status: string;
        }[];
      };
      complete_and_bill: {
        Args: {
          p_client_request_id: string;
          p_discount: number;
          p_expected_version?: number;
          p_items: Json;
          p_payment: Json;
          p_tax: number;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      complete_job: {
        Args: { p_id: string; p_lease_token: string };
        Returns: boolean;
      };
      complete_visit: {
        Args: {
          p_client_request_id: string;
          p_expected_version?: number;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      confirm_appointment: {
        Args: {
          p_client_request_id: string;
          p_expected_version?: number;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      consent_snapshot: {
        Args: { p_patient_id: string; p_tenant_id: string };
        Returns: Json;
      };
      consult_assist_context: { Args: { p_tenant_id: string }; Returns: Json };
      consult_screen: {
        Args: { p_tenant_id: string; p_visit_id: string };
        Returns: Json;
      };
      consume_invitation: { Args: { p_token_hash: string }; Returns: string };
      consume_invitation_for: {
        Args: { p_token_hash: string; p_user_id: string };
        Returns: string;
      };
      consume_reschedule_token: {
        Args: { p_new_at: string; p_token: string };
        Returns: Json;
      };
      create_clinic_with_owner: { Args: { p_name: string }; Returns: string };
      create_invoice: {
        Args: {
          p_client_request_id: string;
          p_discount?: number;
          p_items: Json;
          p_tax?: number;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      create_reschedule_token: {
        Args: { p_visit_id: string };
        Returns: string;
      };
      create_share_token: {
        Args: { p_resource_id: string; p_resource_type: string };
        Returns: {
          expires_at: string;
          token: string;
        }[];
      };
      current_user_tenant_ids: {
        Args: Record<PropertyKey, never>;
        Returns: string[];
      };
      defer_job: {
        Args: {
          p_error_code: string;
          p_id: string;
          p_lease_token: string;
          p_retry_at: string;
        };
        Returns: string;
      };
      enabled_specialties: {
        Args: Record<PropertyKey, never>;
        Returns: string[];
      };
      enqueue_message: {
        Args: {
          p_channel: string;
          p_dedupe_key?: string;
          p_message_type: string;
          p_metadata: Json;
          p_patient_id: string;
          p_recipient_phone: string;
          p_recipient_user_id: string;
          p_run_at?: string;
          p_template_id: string;
          p_template_params: Json;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      enqueue_message_system: {
        Args: {
          p_channel: string;
          p_dedupe_key?: string;
          p_message_type: string;
          p_metadata: Json;
          p_patient_id: string;
          p_recipient_phone: string;
          p_recipient_user_id: string;
          p_run_at?: string;
          p_system_actor: string;
          p_template_id: string;
          p_template_params: Json;
          p_visit_id: string;
        };
        Returns: Json;
      };
      enqueue_unmatched_reply_system: {
        Args: {
          p_dedupe_key: string;
          p_system_actor: string;
          p_template_id: string;
          p_to: string;
        };
        Returns: string;
      };
      enqueue_walk_in: {
        Args: {
          p_client_request_id: string;
          p_doctor_id: string;
          p_duration_minutes?: number;
          p_new_patient: Json;
          p_patient_id: string;
          p_priority: string;
          p_reason?: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      enqueue_webhook_event: {
        Args: {
          p_event_type: string;
          p_subject_id: string;
          p_subscription_id?: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      enqueue_webhook_event_system: {
        Args: {
          p_event_type: string;
          p_subject_id: string;
          p_system_actor: string;
        };
        Returns: Json;
      };
      fail_job: {
        Args: {
          p_error_code: string;
          p_id: string;
          p_lease_token: string;
          p_retry_at?: string;
          p_retryable: boolean;
        };
        Returns: string;
      };
      finalize_visit_amendment: {
        Args: {
          p_client_request_id: string;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      find_patient_duplicates: {
        Args: { p_age: number; p_dob: string; p_name: string; p_phone: string };
        Returns: {
          age: number;
          date_of_birth: string;
          full_name: string;
          id: string;
          last_visit_at: string;
          phone_last4: string;
          reasons: string[];
          sex: string;
          strength: string;
        }[];
      };
      get_reschedule_context: {
        Args: { p_from: string; p_to: string; p_token: string };
        Returns: Json;
      };
      get_reschedule_slots: {
        Args: { p_date: string; p_token: string };
        Returns: Json;
      };
      get_tenant_table_rls_policies: {
        Args: Record<PropertyKey, never>;
        Returns: {
          cmd: string;
          policy_name: string;
          qual: string;
          rls_enabled: boolean;
          roles: string[];
          table_name: string;
          with_check: string;
        }[];
      };
      has_permission: {
        Args: { p_perm: string; p_tenant: string };
        Returns: boolean;
      };
      inbound_webhook_begin: {
        Args: { p_dedupe_key: string; p_provider: string };
        Returns: string;
      };
      inbound_webhook_finish: {
        Args: { p_dedupe_key: string; p_outcome: string; p_provider: string };
        Returns: undefined;
      };
      invitation_accept_context: {
        Args: { p_token_hash: string };
        Returns: Json;
      };
      invitation_issue_token: {
        Args: { p_invitation_id: string; p_token_version: number };
        Returns: string;
      };
      invite_staff:
        | {
            Args: { p_email: string; p_role: string; p_tenant: string };
            Returns: Json;
          }
        | {
            Args: { p_email: string; p_roles: string[]; p_tenant: string };
            Returns: Json;
          };
      invoice_sheet: {
        Args: { p_invoice_id: string; p_tenant_id: string };
        Returns: Json;
      };
      is_platform_admin: { Args: Record<PropertyKey, never>; Returns: boolean };
      is_safe_storage_key: { Args: { p_path: string }; Returns: boolean };
      is_valid_weekly_schedule: {
        Args: { p_schedule: Json };
        Returns: boolean;
      };
      issue_queue_token: {
        Args: { p_priority?: string; p_visit_id: string };
        Returns: {
          queue_token_id: string;
          reused: boolean;
          token_date: string;
          token_number: number;
        }[];
      };
      jobs_runner_begin: {
        Args: { p_source: string; p_worker: string };
        Returns: number;
      };
      jobs_runner_end: {
        Args: {
          p_claimed: number;
          p_dead: number;
          p_done: number;
          p_error_code: string;
          p_ok: boolean;
          p_retried: number;
          p_run_id: number;
        };
        Returns: undefined;
      };
      log_audit: {
        Args: {
          p_action: string;
          p_entity_id: string;
          p_entity_type: string;
          p_metadata: Json;
          p_tenant: string;
        };
        Returns: number;
      };
      log_auth_event: {
        Args: {
          p_aal?: string;
          p_event: string;
          p_method?: string;
          p_tenant_id?: string;
          p_ua_class?: string;
          p_user_id: string;
        };
        Returns: boolean;
      };
      mark_no_show: {
        Args: {
          p_client_request_id: string;
          p_expected_version?: number;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      mark_signup_completed: {
        Args: Record<PropertyKey, never>;
        Returns: boolean;
      };
      my_account_security: { Args: Record<PropertyKey, never>; Returns: Json };
      my_billing_overview: { Args: Record<PropertyKey, never>; Returns: Json };
      my_clinic_creation_eligibility: {
        Args: Record<PropertyKey, never>;
        Returns: string;
      };
      my_entitlements: {
        Args: { p_tenant: string };
        Returns: {
          enabled: boolean;
          key: string;
          limit_value: number;
        }[];
      };
      my_saas_refunds: { Args: Record<PropertyKey, never>; Returns: Json };
      my_tenant_access: { Args: { p_tenant: string }; Returns: string };
      my_totp_enrolled: { Args: Record<PropertyKey, never>; Returns: boolean };
      my_totp_factor: { Args: Record<PropertyKey, never>; Returns: Json };
      normalize_indian_phone_e164: {
        Args: { raw_phone: string };
        Returns: string;
      };
      ops_alert_notified: {
        Args: {
          p_alert_id: string;
          p_provider_message_id: string;
          p_seq: number;
        };
        Returns: boolean;
      };
      ops_alert_payload: { Args: { p_alert_id: string }; Returns: Json };
      ops_ingest_error: {
        Args: { p_event: Json; p_ingest_key: string };
        Returns: undefined;
      };
      ops_ingest_rum: {
        Args: { p_environment: string; p_release: string; p_samples: Json };
        Returns: undefined;
      };
      patient_documents_page: {
        Args: {
          p_cursor?: Json;
          p_limit?: number;
          p_patient_id: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      patient_history_page: {
        Args: {
          p_cursor?: Json;
          p_filters?: Json;
          p_limit?: number;
          p_patient_id: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      patient_profile: {
        Args: {
          p_patient_id: string;
          p_record_view?: boolean;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      patient_restriction_lift: {
        Args: {
          p_client_request_id: string;
          p_patient_id: string;
          p_reason: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      patient_snapshot: {
        Args: {
          p_exclude_visit_id?: string;
          p_patient_id: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      patients_page: {
        Args: {
          p_cursor?: Json;
          p_filters?: Json;
          p_limit?: number;
          p_q?: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      peek_invitation: { Args: { p_token_hash: string }; Returns: Json };
      permission_matrix: {
        Args: Record<PropertyKey, never>;
        Returns: {
          perm: string;
          role: string;
        }[];
      };
      platform_add_reminder_credits: {
        Args: { p_extra: number; p_reason: string; p_tenant: string };
        Returns: Json;
      };
      platform_apply_coupon_to_tenant: {
        Args: { p_code: string; p_reason: string; p_tenant: string };
        Returns: Json;
      };
      platform_approve_purge: {
        Args: {
          p_batch: string;
          p_confirm: string;
          p_override_reason?: string;
          p_reason: string;
        };
        Returns: Json;
      };
      platform_cancel_purge_batch: {
        Args: { p_batch: string; p_reason: string };
        Returns: undefined;
      };
      platform_coupon_detail: { Args: { p_coupon: string }; Returns: Json };
      platform_coupon_list: { Args: Record<PropertyKey, never>; Returns: Json };
      platform_create_coupon: { Args: { p_spec: Json }; Returns: Json };
      platform_create_plan_price: {
        Args: {
          p_active_from: string;
          p_base_amount_paise: number;
          p_plan_code: string;
          p_provider_plan_id: string;
          p_tax_rate_bp: number;
        };
        Returns: Json;
      };
      platform_dead_letters: {
        Args: Record<PropertyKey, never>;
        Returns: Json[];
      };
      platform_extend_trial: {
        Args: { p_days: number; p_reason: string; p_tenant: string };
        Returns: Json;
      };
      platform_generate_codes: {
        Args: {
          p_assigned_emails: string[];
          p_count: number;
          p_coupon: string;
          p_prefix: string;
          p_single_use: boolean;
        };
        Returns: Json;
      };
      platform_grant_override: {
        Args: {
          p_enabled: boolean;
          p_expires_at: string;
          p_key: string;
          p_limit: number;
          p_reason: string;
          p_tenant: string;
        };
        Returns: Json;
      };
      platform_lifecycle_queue: {
        Args: Record<PropertyKey, never>;
        Returns: Json;
      };
      platform_open_alerts: {
        Args: Record<PropertyKey, never>;
        Returns: Json[];
      };
      platform_plans_catalogue: {
        Args: Record<PropertyKey, never>;
        Returns: Json;
      };
      platform_purge_dry_run: { Args: { p_tenants?: string[] }; Returns: Json };
      platform_refund_payment_once: {
        Args: {
          p_amount_paise: number;
          p_payment: string;
          p_reason: string;
          p_reason_code: string;
          p_request: string;
          p_speed: string;
          p_tenant: string;
        };
        Returns: Json;
      };
      platform_register_provider_offer: {
        Args: {
          p_coupon: string;
          p_cycles: number;
          p_offer_amount_paise: number;
          p_plan_price: string;
          p_provider_offer_id: string;
          p_redemption_type: string;
          p_supply_type: string;
        };
        Returns: Json;
      };
      platform_reminder_usage: { Args: { p_tenant: string }; Returns: Json };
      platform_replay_dead_letter: {
        Args: { p_job: string; p_reason: string };
        Returns: undefined;
      };
      platform_request_reconcile: {
        Args: { p_reason: string; p_tenant: string };
        Returns: string;
      };
      platform_reset_member_mfa_record: {
        Args: { p_reason: string; p_user: string };
        Returns: string[];
      };
      platform_revoke_override: {
        Args: { p_key: string; p_reason: string; p_tenant: string };
        Returns: undefined;
      };
      platform_revoke_redemption: {
        Args: { p_reason: string; p_redemption: string };
        Returns: Json;
      };
      platform_rum_report: { Args: { p_days: number }; Returns: Json[] };
      platform_run_lifecycle_now: {
        Args: Record<PropertyKey, never>;
        Returns: string;
      };
      platform_set_comp: {
        Args: { p_reason: string; p_tenant: string; p_until: string };
        Returns: Json;
      };
      platform_set_coupon_status: {
        Args: { p_coupon: string; p_reason: string; p_status: string };
        Returns: Json;
      };
      platform_set_plan_entitlement: {
        Args: {
          p_enabled: boolean;
          p_key: string;
          p_limit: number;
          p_plan_code: string;
          p_reason: string;
        };
        Returns: Json;
      };
      platform_set_plan_terms: {
        Args: {
          p_first_charge_grace_days: number;
          p_plan_code: string;
          p_reason: string;
          p_renewal_grace_days: number;
          p_trial_days: number;
        };
        Returns: Json;
      };
      platform_set_product_availability: {
        Args: {
          p_plan_code: string;
          p_purchasable: boolean;
          p_visibility: string;
        };
        Returns: Json;
      };
      platform_set_reminder_limit: {
        Args: { p_limit: number; p_reason: string; p_tenant: string };
        Returns: Json;
      };
      platform_tenant_detail: { Args: { p_tenant: string }; Returns: Json };
      platform_tenant_list: { Args: { p_filter?: Json }; Returns: Json[] };
      platform_touch_session: {
        Args: Record<PropertyKey, never>;
        Returns: string;
      };
      platform_update_settings: {
        Args: { p_patch: Json; p_reason: string };
        Returns: Json;
      };
      platform_whoami: { Args: Record<PropertyKey, never>; Returns: Json };
      privacy_execute_system: {
        Args: { p_now: string; p_request_id: string };
        Returns: Json;
      };
      privacy_request_create: {
        Args: {
          p_client_request_id: string;
          p_kind: string;
          p_note: string;
          p_patient_id: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      privacy_request_decide: {
        Args: {
          p_client_request_id: string;
          p_decision: string;
          p_reason: string;
          p_request_id: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      privacy_request_withdraw: {
        Args: {
          p_client_request_id: string;
          p_request_id: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      promote_waitlist_entry: {
        Args: {
          p_client_request_id: string;
          p_doctor_id?: string;
          p_duration_minutes?: number;
          p_entry_id: string;
          p_overbook?: boolean;
          p_scheduled_at: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      rate_limit_hit: {
        Args: { p_key?: string; p_policy: string };
        Returns: {
          allowed: boolean;
          remaining: number;
          reset_at: string;
        }[];
      };
      reactivate_member: {
        Args: {
          p_client_request_id: string;
          p_membership_id: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      readiness_probe: {
        Args: { p_expected_migration?: string };
        Returns: Json;
      };
      record_consent: {
        Args: {
          p_channel?: string;
          p_client_request_id: string;
          p_evidence: string;
          p_guardian_name?: string;
          p_guardian_relation?: string;
          p_language?: string;
          p_notice_version: string;
          p_patient_id: string;
          p_purpose: string;
          p_status: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      record_patient_allergies: {
        Args: {
          p_allergies: Json;
          p_client_request_id: string;
          p_expected: Json;
          p_patient_id: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      record_patient_reply_opt_out: {
        Args: { p_queue_id: string; p_system_actor: string };
        Returns: Json;
      };
      record_patient_reply_opt_out_by_number: {
        Args: { p_sender: string; p_system_actor: string };
        Returns: Json;
      };
      record_payment: {
        Args: {
          p_amount: number;
          p_command_id: string;
          p_expected_invoice_version?: number;
          p_invoice_id: string;
          p_method: string;
          p_notes?: string;
          p_reference: string;
          p_system_actor?: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      record_vitals: {
        Args: { p_tenant_id: string; p_visit_id: string; p_vitals: Json };
        Returns: Json;
      };
      reference_shard: {
        Args: { p_catalogue: string; p_shard: number; p_tenant_id: string };
        Returns: Json;
      };
      referral_directory_search: {
        Args: { p_query: string };
        Returns: {
          id: string;
          name: string;
        }[];
      };
      referral_source_clinics: {
        Args: { p_ids: string[] };
        Returns: {
          id: string;
          name: string;
          phone: string;
        }[];
      };
      referrals_page: {
        Args: {
          p_cursor?: Json;
          p_direction?: string;
          p_filters?: Json;
          p_limit?: number;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      refund_payment: {
        Args: {
          p_amount: number;
          p_client_request_id: string;
          p_expected_version?: number;
          p_invoice_id: string;
          p_method: string;
          p_reason: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      register_and_book: {
        Args: {
          p_client_request_id: string;
          p_doctor_id: string;
          p_duration_minutes: number;
          p_new_patient: Json;
          p_overbook: boolean;
          p_override_block?: boolean;
          p_override_off_duty?: boolean;
          p_patient_id: string;
          p_reason?: string;
          p_scheduled_at: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      register_patient: {
        Args: {
          p_client_request_id: string;
          p_patient: Json;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      release_job: {
        Args: { p_id: string; p_lease_token: string };
        Returns: boolean;
      };
      reminder_limit_warnings_system: {
        Args: {
          p_action: string;
          p_month: string;
          p_now: string;
          p_tenant: string;
          p_threshold: number;
        };
        Returns: Json;
      };
      reminder_scan_system: {
        Args: { p_limit: number; p_now: string };
        Returns: Json;
      };
      remove_doctor_signature: {
        Args: Record<PropertyKey, never>;
        Returns: Json;
      };
      remove_invoice_item: {
        Args: {
          p_client_request_id: string;
          p_expected_version?: number;
          p_invoice_id: string;
          p_item_id: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      remove_member: {
        Args: { p_membership_id: string; p_reason: string };
        Returns: Json;
      };
      reopen_visit_for_amendment: {
        Args: {
          p_client_request_id: string;
          p_reason: string;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      repeat_visit_plan: {
        Args: {
          p_client_request_id: string;
          p_parts: string[];
          p_source_visit_id: string;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      request_clinic_deletion: { Args: { p_confirm: string }; Returns: Json };
      request_tenant_export: {
        Args: Record<PropertyKey, never>;
        Returns: string;
      };
      reschedule_token_visit: { Args: { p_token: string }; Returns: Json };
      reschedule_visit: {
        Args: {
          p_client_request_id: string;
          p_doctor_id?: string;
          p_duration_minutes?: number;
          p_expected_version?: number;
          p_new_scheduled_at: string;
          p_notify?: boolean;
          p_overbook?: boolean;
          p_override_block?: boolean;
          p_override_off_duty?: boolean;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      resend_invitation: { Args: { p_invitation_id: string }; Returns: Json };
      resolve_share_token: {
        Args: { p_kinds: string[]; p_token: string };
        Returns: Json;
      };
      retention_settings_set: {
        Args: {
          p_client_request_id: string;
          p_clinical_years: number;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      retention_sweep_system: {
        Args: { p_batch: number; p_now: string };
        Returns: Json;
      };
      revoke_invitation: { Args: { p_invitation_id: string }; Returns: Json };
      revoke_share_token: { Args: { p_token_id: string }; Returns: string };
      rx_allergy_context: {
        Args: { p_tenant_id: string; p_visit_id: string };
        Returns: Json;
      };
      save_billing_profile: {
        Args: {
          p_address: string;
          p_billing_email: string;
          p_expected_version?: number;
          p_gstin: string;
          p_legal_name: string;
          p_plans_branches: boolean;
          p_state_code: string;
          p_tenant_id: string;
          p_whatsapp_billing_opt_in: boolean;
        };
        Returns: Json;
      };
      save_consultation_draft: {
        Args: {
          p_ai_provenance?: Json;
          p_client_request_id: string;
          p_expected_version: number;
          p_patch: Json;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      schedule_range: {
        Args: {
          p_from: string;
          p_include_slots?: boolean;
          p_tenant_id: string;
          p_to: string;
        };
        Returns: Json;
      };
      search_diagnoses: {
        Args: {
          p_limit?: number;
          p_specialty?: string;
          p_tenant_id: string;
          p_terms: string[];
        };
        Returns: {
          icd11_code: string;
          id: string;
          is_chronic: boolean;
          is_custom: boolean;
          name: string;
          snomed_concept_id: string;
        }[];
      };
      search_medicines: {
        Args: { p_limit?: number; p_query: string; p_tenant_id: string };
        Returns: {
          dosage: string;
          dose_form: string;
          duration: string;
          generic_name: string;
          id: string;
          kind: string;
          medicine_name: string;
          substance_ids: string[];
          timing: string;
        }[];
      };
      search_patients: {
        Args: { p_limit?: number; p_query: string };
        Returns: {
          age: number;
          date_of_birth: string;
          full_name: string;
          id: string;
          last_visit_at: string;
          phone_last4: string;
          rank: number;
          sex: string;
        }[];
      };
      search_substances: {
        Args: { p_limit?: number; p_query: string; p_tenant_id: string };
        Returns: {
          id: string;
          substance_name: string;
        }[];
      };
      session_bootstrap: { Args: { p_tenant_id: string }; Returns: Json };
      session_is_live: { Args: Record<PropertyKey, never>; Returns: boolean };
      session_status_check: { Args: { p_tenant: string }; Returns: Json };
      set_ai_opt_in: {
        Args: { p_enabled: boolean; p_tenant: string; p_terms_version: string };
        Returns: {
          accepted_at: string | null;
          accepted_by: string | null;
          accepted_terms_version: string | null;
          enabled: boolean;
          tenant_id: string;
          updated_at: string;
        };
        SetofOptions: {
          from: "*";
          to: "tenant_ai_settings";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      set_clinic_logo: {
        Args: { p_md5: string; p_path: string; p_sha256: string };
        Returns: Json;
      };
      set_doctor_signature_print: {
        Args: { p_enabled: boolean };
        Returns: boolean;
      };
      set_invoice_discount: {
        Args: {
          p_client_request_id: string;
          p_discount: number;
          p_expected_version?: number;
          p_invoice_id: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      set_member_roles: {
        Args: {
          p_client_request_id: string;
          p_expected_roles: string[];
          p_membership_id: string;
          p_roles: string[];
          p_tenant_id: string;
        };
        Returns: Json;
      };
      share_object_path: {
        Args: {
          p_owner_id: string;
          p_path: string;
          p_tenant_id: string;
          p_type: string;
        };
        Returns: string;
      };
      share_resource_tenant: {
        Args: { p_id: string; p_type: string };
        Returns: string;
      };
      share_token_hash: { Args: { p_token: string }; Returns: string };
      share_token_object: {
        Args: { p_kinds: string[]; p_token: string };
        Returns: Json;
      };
      share_token_resource: {
        Args: { p_resource_id: string; p_tenant_id: string; p_type: string };
        Returns: Json;
      };
      share_type_roles: { Args: { p_type: string }; Returns: string[] };
      show_limit: { Args: Record<PropertyKey, never>; Returns: number };
      show_trgm: { Args: { "": string }; Returns: string[] };
      sign_and_bill_context: {
        Args: { p_tenant_id: string; p_visit_id: string };
        Returns: Json;
      };
      sign_consultation: {
        Args: {
          p_client_request_id: string;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      signature_capture_info: { Args: { p_token: string }; Returns: Json };
      slot_board: {
        Args: {
          p_date: string;
          p_doctor_id: string;
          p_exclude_visit_id?: string;
        };
        Returns: Json;
      };
      slot_check: {
        Args: {
          p_doctor_id: string;
          p_duration_minutes: number;
          p_exclude_visit_id?: string;
          p_start: string;
        };
        Returns: Json;
      };
      slot_suggestion_context: {
        Args: { p_doctor_id: string; p_patient_id: string };
        Returns: {
          avg_consult_minutes: number;
          consult_samples: number;
          preferred_band: string;
        }[];
      };
      stage_doctor_signature: {
        Args: { p_png: string; p_source: string };
        Returns: Json;
      };
      start_consultation: {
        Args: {
          p_client_request_id: string;
          p_expected_version?: number;
          p_tenant_id: string;
          p_visit_id: string;
        };
        Returns: Json;
      };
      start_job: {
        Args: { p_id: string; p_lease_token: string };
        Returns: number;
      };
      start_signature_capture: {
        Args: Record<PropertyKey, never>;
        Returns: Json;
      };
      storage_deletion_claim_system: {
        Args: { p_limit: number };
        Returns: {
          bucket: string;
          id: string;
          path: string;
        }[];
      };
      storage_deletion_finish_system: {
        Args: { p_done: string[]; p_failed: string[] };
        Returns: Json;
      };
      submit_signature_capture: {
        Args: { p_png: string; p_token: string };
        Returns: Json;
      };
      suspend_member: {
        Args: {
          p_client_request_id: string;
          p_membership_id: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      team_page: { Args: { p_tenant_id: string }; Returns: Json };
      tenant_access_for_system: { Args: { p_tenant: string }; Returns: string };
      tenant_export_download: {
        Args: { p_export: string; p_part: string };
        Returns: string;
      };
      tenant_export_system: {
        Args: { p_action: string; p_args?: Json; p_export: string };
        Returns: Json;
      };
      tenant_lifecycle_system: {
        Args: {
          p_action: string;
          p_ids?: string[];
          p_limit?: number;
          p_now: string;
        };
        Returns: Json;
      };
      tenant_local_date: {
        Args: { p_at: string; p_tenant: string };
        Returns: string;
      };
      today_board: {
        Args: {
          p_date?: string;
          p_doctor_id?: string;
          p_mode: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      transfer_ownership: {
        Args: {
          p_client_request_id: string;
          p_membership_id: string;
          p_step_down: boolean;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      update_invoice_item: {
        Args: {
          p_client_request_id: string;
          p_expected_version?: number;
          p_invoice_id: string;
          p_item: Json;
          p_item_id: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      visit_slot: { Args: { p_at: string; p_mins: number }; Returns: unknown };
      visits_page: {
        Args: {
          p_cursor?: Json;
          p_filters?: Json;
          p_limit?: number;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      void_invoice: {
        Args: {
          p_client_request_id: string;
          p_expected_version?: number;
          p_invoice_id: string;
          p_method: string;
          p_reason: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      void_patient_document: {
        Args: {
          p_client_request_id: string;
          p_document_id: string;
          p_reason: string;
          p_tenant_id: string;
        };
        Returns: Json;
      };
      webhook_delivery_claim: {
        Args: { p_id: string };
        Returns: {
          endpoint_url: string;
          event_type: string;
          id: string;
          is_active: boolean;
          max_retries: number;
          payload: string;
          previous_signing_secret: string;
          retry_count: number;
          signing_secret: string;
          subscription_id: string;
          subscription_tenant_id: string;
          tenant_id: string;
        }[];
      };
      webhook_delivery_finish: {
        Args: {
          p_duration_ms: number;
          p_error_code: string;
          p_id: string;
          p_retryable: boolean;
          p_status_code: number;
          p_success: boolean;
        };
        Returns: {
          new_status: string;
          next_retry_at: string;
        }[];
      };
      webhook_secret_rotate: {
        Args: { p_subscription_id: string; p_tenant_id: string };
        Returns: Json;
      };
      webhook_subscription_create: {
        Args: {
          p_endpoint_url: string;
          p_event_types: string[];
          p_tenant_id: string;
        };
        Returns: Json;
      };
      whatsapp_service_window_open: {
        Args: { p_to: string };
        Returns: boolean;
      };
      whatsapp_service_window_record: {
        Args: { p_at?: string; p_from: string };
        Returns: undefined;
      };
    };
    Enums: {
      [_ in never]: never;
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">;

type DefaultSchema = DatabaseWithoutInternals[Extract<
  keyof Database,
  "public"
>];

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R;
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R;
      }
      ? R
      : never
    : never;

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I;
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I;
      }
      ? I
      : never
    : never;

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U;
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U;
      }
      ? U
      : never
    : never;

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    keyof DefaultSchema["Enums"] | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never;

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never;

export const Constants = {
  public: {
    Enums: {},
  },
} as const;
