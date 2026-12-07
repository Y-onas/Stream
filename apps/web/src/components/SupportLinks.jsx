import {Icon} from './Icons';

export function platformSupportContacts(platform){
  if(!platform)return null;
  if(platform.supportContacts)return platform.supportContacts;
  return platform.supportUrl?[{username:platform.supportUsername,url:platform.supportUrl,displayName:platform.supportDisplayName}]:[];
}

export function SupportLinks({contacts,singleLabel='Message support',message}){
  if(!contacts.length)return null;
  const choose=contacts.length>1;
  return <div className="support-options">
    {choose&&<p>Choose a support contact.</p>}
    <ul aria-label="Telegram support contacts">
      {contacts.map(contact=>{
        const url=new URL(contact.url);
        if(message)url.searchParams.set('text',message);
        const title=choose?(contact.displayName||contact.username):singleLabel;
        const detail=choose?(contact.displayName&&contact.username):[contact.displayName,contact.username].filter(Boolean).join(' · ');
        return <li key={contact.url}><a className="support-message" href={url.href} target="_blank" rel="noopener noreferrer">
          <span className="support-contact-label"><strong>{title}</strong>{detail&&<small>{detail}</small>}{contact.hours&&<small>{contact.hours}</small>}</span>
          <Icon name="right" size={18}/>
        </a></li>;
      })}
    </ul>
  </div>;
}
