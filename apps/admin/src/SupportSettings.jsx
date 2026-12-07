import {useState} from 'react';
import {Check,Editor,Field,Reason,Table,formString,useAdmin} from './AdminUI';

function ContactEditor({settings,index,onClose}){
 const {request,changed}=useAdmin();
 const current=settings.supportContacts[index];
 async function save(form){
  const contact={
   username:formString(form,'username'),
   displayName:formString(form,'displayName'),
   hours:formString(form,'hours'),
   active:form.has('active')
  };
  const contacts=[...settings.supportContacts];
  if(current)contacts[index]=contact;
  else contacts.push(contact);
  await request('/settings/support-contacts',{json:{version:settings.version,contacts,reason:formString(form,'reason')}});
  changed('Support contacts saved.');
 }
 return <Editor title={current?'Edit support contact':'Add support contact'} onClose={onClose} onSubmit={save}>
  <Field label="Telegram username or t.me account URL" name="username" defaultValue={current?.username} maxLength={140}/>
  <Field label="Display name (optional)" name="displayName" defaultValue={current?.displayName} maxLength={80} required={false}/>
  <Field label="Support hours and timezone (optional)" name="hours" defaultValue={current?.hours} maxLength={120} required={false}/>
  <Check label="Active and visible to users" name="active" defaultChecked={current?.active??true}/>
  <Reason/>
 </Editor>;
}

export function SupportSettings({settings}){
 const [editing,setEditing]=useState(null);
 const contacts=settings.supportContacts;
 return <section className="settings-summary">
  <div className="panel-heading">
   <h2>Telegram support</h2>
   <button type="button" className="admin-button gold" disabled={contacts.length>=20} onClick={()=>setEditing(contacts.length)}>Add contact</button>
  </div>
  <p>Users can choose from your active contacts. Support hours appear beside the contact.</p>
  {contacts.length?<Table label="Telegram support contacts" items={contacts.map((contact,index)=>({...contact,id:contact.username,index}))} columns={[
   ['Contact',contact=><>{contact.displayName||'@'+contact.username}{contact.displayName&&<small>@{contact.username}</small>}</>],
   ['Hours',contact=>contact.hours||'—'],
   ['Visibility',contact=>contact.active?'Active':'Inactive'],
   ['',contact=><button type="button" onClick={()=>setEditing(contact.index)}>Edit</button>]
  ]}/>:<p>No support contacts configured.</p>}
  {editing!==null&&<ContactEditor settings={settings} index={editing} onClose={()=>setEditing(null)}/>}
 </section>;
}
