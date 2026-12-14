with demo as (select m.tenant_id from memberships m join auth.users u on u.id=m.user_id where m.role='owner' and u.email like '%.demo.example.test')
select 'completed_unsigned', count(*) from visits v where v.tenant_id in (select tenant_id from demo) and v.status='completed' and v.signed_at is null
union all select 'signed_without_content', count(*) from visits v where v.tenant_id in (select tenant_id from demo) and v.signed_at is not null and not exists (select 1 from consultation_diagnoses d where d.visit_id=v.id) 
union all select 'completed_without_rx', count(*) from visits v where v.tenant_id in (select tenant_id from demo) and v.status='completed' and not exists (select 1 from prescriptions p where p.visit_id=v.id and p.status='active' and p.signed_at is not null)
union all select 'completed_without_invoice', count(*) from visits v where v.tenant_id in (select tenant_id from demo) and v.status='completed' and not exists (select 1 from invoices i where i.visit_id=v.id)
union all select 'invoice_on_unfinished_visit', count(*) from invoices i join visits v on v.id=i.visit_id where v.tenant_id in (select tenant_id from demo) and v.status<>'completed'
union all select 'invoice_items_mismatch', count(*) from invoices i where i.tenant_id in (select tenant_id from demo) and i.subtotal <> (select coalesce(sum(total_price),0) from invoice_items it where it.invoice_id=i.id)
union all select 'overpaid', count(*) from invoices i where i.tenant_id in (select tenant_id from demo) and (select coalesce(sum(amount),0) from payments p where p.invoice_id=i.id) > i.total_amount
union all select 'paid_status_wrong', count(*) from invoices i where i.tenant_id in (select tenant_id from demo) and ((i.status='paid') <> ((select coalesce(sum(amount),0) from payments p where p.invoice_id=i.id) >= i.total_amount))
union all select 'invoices_partial', count(*) from invoices i where i.tenant_id in (select tenant_id from demo) and i.status='issued'
union all select 'invoice_day_ne_visit_day', count(*) from invoices i join visits v on v.id=i.visit_id where v.tenant_id in (select tenant_id from demo) and (i.created_at at time zone 'Asia/Kolkata')::date <> (v.created_at at time zone 'Asia/Kolkata')::date and v.origin_type='walk_in'
union all select 'payment_before_invoice', count(*) from payments p join invoices i on i.id=p.invoice_id where i.tenant_id in (select tenant_id from demo) and p.recorded_at < i.created_at
union all select 'followup_patient_mismatch', count(*) from follow_ups f join visits v on v.id=f.visit_id where f.tenant_id in (select tenant_id from demo) and v.patient_id<>f.patient_id
union all select 'followup_before_visit', count(*) from follow_ups f join visits v on v.id=f.visit_id where f.tenant_id in (select tenant_id from demo) and f.follow_up_date <= (coalesce(v.scheduled_at, v.created_at) at time zone 'Asia/Kolkata')::date
union all select 'outside_hours', count(*) from visits v where v.tenant_id in (select tenant_id from demo) and v.booked_outside_hours
union all select 'patient_after_visit', count(*) from visits v join patients p on p.id=v.patient_id where v.tenant_id in (select tenant_id from demo) and p.created_at > v.created_at
union all select 'non_synthetic_phone', count(*) from patients p where p.tenant_id in (select tenant_id from demo) and p.phone not like '+9190000000__'
union all select 'non_demo_staff_email', count(*) from memberships m join auth.users u on u.id=m.user_id where m.tenant_id in (select tenant_id from demo) and u.email not like '%.demo.example.test'
union all select 'visits_today', count(*) from visits v where v.tenant_id in (select tenant_id from demo) and (coalesce(v.scheduled_at,v.created_at) at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date
union all select 'history_future', count(*) from visits v where v.tenant_id in (select tenant_id from demo) and v.created_at > now()
union all select 'multi_role_members', count(*) from memberships m where m.tenant_id in (select tenant_id from demo) and cardinality(m.roles)>1
union all select 'no_access_full', count(*) from demo d where billing_internal.tenant_access_level(d.tenant_id, now()) <> 'full';
